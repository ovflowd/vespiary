import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runCommand } from '#core/process.mjs';

/** @import { Check } from '../types.d.ts' */

const CHECK = { id: 'scheduler', label: 'CPU scheduler' };

/** The slice of the jobs, in the system manager or in the user's. */
const SLICE = 'vespiary.slice';

/** Schedulers that were measured to all but ignore nice and CPU weight. */
const IGNORES_PRIORITY = /^lavd/;

const HELP = `jobs do not give way to other programs. As root, keep some CPUs free of them, for example: systemctl set-property ${SLICE} AllowedCPUs=2-<last CPU> (with --user for a user service) (docs/capacity.md#jobs-give-way)`;

/**
 * @param {string} path - A sysfs file
 * @returns {Promise<string>} What it says, or nothing where it is missing
 */
const said = async path => {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text.trim();
};

/**
 * @param {NodeJS.ProcessEnv} env - The environment systemctl runs in
 * @returns {Promise<boolean>} Whether jobs are kept from some CPUs
 */
const keptApart = async env => {
  for (const manager of ['--system', '--user']) {
    const { stdout } = await runCommand(
      'systemctl',
      [manager, 'show', '--property=AllowedCPUs', '--value', SLICE],
      { env }
    );
    if (stdout.trim()) {
      return true;
    }
  }
  return false;
};

/**
 * Warns when a `sched_ext` scheduler has replaced the one of the kernel, which
 * the priority of jobs relies on.
 *
 * @param {{ env: NodeJS.ProcessEnv, sysfs?: string }} options - The
 * environment, and another directory for tests
 * @returns {Promise<Check | null>} The check, or nothing under the kernel's own
 * scheduler
 */
export const schedulerCheck = async ({ env, sysfs = '/sys/kernel' }) => {
  const state = await said(join(sysfs, 'sched_ext', 'state'));
  if (state !== 'enabled') {
    return null;
  }

  const ops = await said(join(sysfs, 'sched_ext', 'root', 'ops'));
  const [name = 'sched_ext'] = /^[a-z\d]+/i.exec(ops) ?? [];
  const scheduler = `scx_${name}`;
  const apart = await keptApart(env);
  if (apart) {
    return {
      ...CHECK,
      status: 'ok',
      detail: `${scheduler}; ${SLICE} has its own CPUs (AllowedCPUs)`,
    };
  }

  return IGNORES_PRIORITY.test(name)
    ? {
        ...CHECK,
        status: 'warn',
        detail: `${scheduler} ignores nice and CPU weight, so ${HELP}`,
      }
    : {
        ...CHECK,
        status: 'info',
        detail: `${scheduler} may ignore nice and CPU weight. If it does, ${HELP}`,
      };
};
