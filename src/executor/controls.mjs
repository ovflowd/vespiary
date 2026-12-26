import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { runCommand } from '#core/process.mjs';

import { SYSTEMD_PROBE_TIMEOUT_MS } from './constants.mjs';
import { NO_DEBUG_SIGNAL } from './debug-signal.mjs';
import { memoryBytes, unitLimits } from './limits.mjs';

/** @import {JobLimits} from './types.d.ts' */

const ceiling = z.number().nonnegative().nullable();
export const launchLimits = z.strictObject({
  memoryMax: ceiling,
  tasksMax: ceiling,
  cpuQuota: z
    .string()
    .regex(/^\d{1,9}(?:\.\d{1,6})?%$/)
    .nullable(),
  state: z.enum(['configured', 'enforced', 'unknown']),
  detached: z.boolean(),
});

/**
 * @param {JobLimits} limits - Requested settings
 * @returns {{ memoryMax: number | null; tasksMax: number; cpuQuota: string | null; }}
 * Bytes for the configured memory limit, plus task and CPU limits.
 */
export const configured = limits => ({
  memoryMax: limits.memoryMax ? memoryBytes(limits.memoryMax) : null,
  tasksMax: limits.tasksMax,
  cpuQuota: limits.cpuQuota,
});

/**
 * @param {string} output - System manager properties
 * @returns {{ memoryMax: number | null; tasksMax: number | null; cpuQuota: string | null; }}
 * Effective systemd limits, with absent limits reported as null.
 */
export const installedLimits = output => {
  const values = Object.fromEntries(
    output
      .trim()
      .split('\n')
      .map(line => line.split('='))
  );
  /**
   * @param {string} key - Unit property
   * @returns {number | null} Null for an unavailable or invalid counter.
   */
  const number = key => {
    const n = Number(values[key]);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const duration = values.CPUQuotaPerSecUSec ?? '';
  const units = new Map([
    ['min', 60000000],
    ['s', 1000000],
    ['ms', 1000],
    ['us', 1],
    ['µs', 1],
  ]);
  const cpu =
    number('CPUQuotaPerSecUSec') ??
    (/^(?:\d+(?:min|ms|us|µs|s) *)+$/.test(duration)
      ? Array.from(duration.matchAll(/(\d+)(min|ms|us|µs|s)/g)).reduce(
          (sum, [, n, u]) => sum + Number(n) * (units.get(u) ?? 0),
          0
        )
      : null);
  return {
    memoryMax: number('EffectiveMemoryMax') ?? number('MemoryMax'),
    tasksMax: number('EffectiveTasksMax') ?? number('TasksMax'),
    cpuQuota: cpu === null ? null : `${cpu / 10000}%`,
  };
};

const PROBE_UNIT = 'vespiary-agent@probe.service';

/** Query a template instance without starting it.
 * @param {string} [unit] - Instance name
 * @returns {Promise<{ memoryMax: number | null; tasksMax: number | null; cpuQuota: string | null; } | null>}
 * Null when the unit cannot be queried.
 */
export const installed = async (unit = PROBE_UNIT) => {
  const result = await runCommand(
    'systemctl',
    [
      'show',
      unit,
      '--property=MemoryMax,EffectiveMemoryMax,TasksMax,EffectiveTasksMax,CPUQuotaPerSecUSec,LoadState',
    ],
    { timeoutMs: SYSTEMD_PROBE_TIMEOUT_MS }
  );
  if (
    result.code !== 0 ||
    /^LoadState=(?!loaded$)/m.test(result.stdout) ||
    !/^MemoryMax=/m.test(result.stdout)
  ) {
    return null;
  }
  return installedLimits(result.stdout);
};

/**
 * Whether the installed agent unit is one of a release that keeps jobs of the
 * same user out of each other's wrappers. Only root can renew it.
 *
 * @param {string} [unit] - Instance name
 * @returns {Promise<boolean | null>} Null when systemd does not say
 */
export const protectsWrappers = async (unit = PROBE_UNIT) => {
  const result = await runCommand(
    'systemctl',
    ['show', unit, '--property=ExecStart,Environment'],
    { timeoutMs: SYSTEMD_PROBE_TIMEOUT_MS }
  );
  if (result.code !== 0 || !/^ExecStart=./m.test(result.stdout)) {
    return null;
  }

  return result.stdout.includes(NO_DEBUG_SIGNAL);
};

/** @param {JobLimits} limits - Settings
 * @param {string} controllers - User manager delegation
 * @returns {string[]} Only the unit properties backed by delegated controllers.
 */
export const delegated = (limits, controllers) => {
  const available = new Set(controllers.trim().split(/\s+/));
  return unitLimits(limits).filter(line => {
    if (line.startsWith('Tasks')) {
      return available.has('pids');
    }
    return available.has(line.startsWith('CPU') ? 'cpu' : 'memory');
  });
};

/** Probe properties separately on disposable units. Never retry a job start.
 * @param {Record<string,string>} env - User manager environment
 * @param {JobLimits} limits - Settings
 * @returns {Promise<string[]>}
 * The properties accepted by the local systemd manager.
 */
export const supportedProperties = async (env, limits) => {
  const options = { env, timeoutMs: SYSTEMD_PROBE_TIMEOUT_MS };
  const manager = await runCommand(
    'systemctl',
    ['--user', 'show', '--property=ControlGroup', '--value'],
    options
  );
  const path = manager.stdout.trim();
  if (manager.code !== 0 || !path.startsWith('/')) {
    return [];
  }
  const controllers = await readFile(
    join('/sys/fs/cgroup', path, 'cgroup.controllers'),
    'utf8'
  ).catch(() => '');
  const properties = [];
  for (const property of delegated(limits, controllers)) {
    const result = await runCommand(
      'systemd-run',
      [
        '--user',
        '--quiet',
        '--collect',
        '--wait',
        `--property=${property}`,
        '--',
        '/bin/true',
      ],
      options
    );
    if (result.code === 0) {
      properties.push(property);
    }
  }
  return properties;
};
