/** @import {PidInfo} from '../types.d.ts' */
/** @import {jobCpu} from '../limits.mjs' */
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';

import { readCgroupPath } from '#core/cgroup-stats.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import { SYSTEMD_PROBE_TIMEOUT_MS } from '../constants.mjs';
import { installed, cpuReport } from '../controls.mjs';
import { JOBS_SLICE, lowerUserSlice } from '../give-way.mjs';
import { systemdAvailable, withUserRuntimeDir } from '../launcher.mjs';

/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

export const POOL_SLICE = 'vespiary-agents.slice';
const ROOT = '/sys/fs/cgroup';
export const SYSTEM_POOL = join(ROOT, JOBS_SLICE, POOL_SLICE);

/**
 * Read a cgroup memory counter, preserving unavailable readings.
 * @param {string} dir - Controller directory
 * @param {string} name - Counter
 * @returns {Promise<number | null>}
 * Null when the counter is unavailable or invalid.
 */
export const memoryCounter = async (dir, name) => {
  const value = await readFile(join(dir, name), 'utf8').catch(() => '');
  const bytes = /^\d+$/.test(value.trim()) ? Number(value) : null;
  return Number.isSafeInteger(bytes) ? bytes : null;
};

/**
 * Anonymous memory excludes file cache and reclaimable kernel objects that
 * can still count toward the host's available memory.
 * @param {string} dir - Controller directory
 * @returns {Promise<number | null>}
 * Bytes, or null when the kernel counter is unavailable.
 */
export const anonymousMemory = async dir => {
  const stat = await readFile(join(dir, 'memory.stat'), 'utf8').catch(() => '');
  const match = /^anon (\d+)$/m.exec(stat);
  const bytes = match ? Number(match[1]) : null;
  return Number.isSafeInteger(bytes) ? bytes : null;
};

/**
 * Confirm a PID is in a dedicated unit before using its counters.
 * @param {number} pid - Wrapper PID
 * @returns {Promise<string | null>}
 * Null if the PID cannot be tied to a Vespiary job unit.
 */
export const jobGroup = async pid => {
  const path = await readCgroupPath(pid);
  return path && /^vespiary-(agent@|job-).+\.service$/.test(basename(path))
    ? join(ROOT, path)
    : null;
};

/**
 * Read cgroup PSI, or host PSI if no slice reading is available.
 * @param {string} path - PSI file
 * @returns {Promise<number | null>}
 * The reported stall average, or null when PSI is unavailable.
 */
export const memoryPressure = async (path = '/proc/pressure/memory') => {
  const value = await readFile(path, 'utf8').catch(() => '');
  const match = /^some avg10=(\d+(?:\.\d+)?)/m.exec(value);
  return match ? Number(match[1]) : null;
};

/**
 * Apply the user pool before launching any transient job units.
 * @param {Record<string,string>} env - User manager environment
 * @param {number} max - Requested ceiling
 * @returns {Promise<string | null>}
 * The active slice path, or null if the launcher has no usable slice.
 */
const configureUserPool = async (env, max) => {
  const options = { env, timeoutMs: SYSTEMD_PROBE_TIMEOUT_MS };
  const existing = await runCommand(
    'systemctl',
    ['--user', 'show', '-p', 'ControlGroup', '--value', POOL_SLICE],
    options
  );
  const previous = existing.stdout.trim();
  if (previous.startsWith('/')) {
    const dir = join(ROOT, previous);
    const used = await memoryCounter(dir, 'memory.current');
    if (used !== null && used > max) {
      return dir;
    }
  } else {
    const probe = await runCommand(
      'systemd-run',
      [
        '--user',
        '--quiet',
        '--collect',
        '--wait',
        `--slice=${POOL_SLICE}`,
        '--',
        '/bin/true',
      ],
      options
    );
    if (probe.code !== 0) {
      return null;
    }
  }
  const applied = await runCommand(
    'systemctl',
    ['--user', 'set-property', '--runtime', POOL_SLICE, `MemoryMax=${max}`],
    options
  );
  if (applied.code !== 0) {
    return null;
  }
  await lowerUserSlice(options);
  const started = await runCommand(
    'systemctl',
    ['--user', 'start', POOL_SLICE],
    options
  );
  if (started.code !== 0) {
    return null;
  }
  const result = await runCommand(
    'systemctl',
    ['--user', 'show', '-p', 'ControlGroup', '--value', POOL_SLICE],
    options
  );
  const path = result.stdout.trim();
  return path.startsWith('/') ? join(ROOT, path) : null;
};

/**
 * Call the root-owned controller through the daemon-only socket.
 * @param {ExecutorRuntime} runtime - Installed launcher socket
 * @param {string} line - Fixed command, unit name and byte counts
 * @returns {Promise<boolean>} True after the kernel accepted the write
 */
const isolatedControl = (runtime, line) =>
  new Promise(resolve => {
    if (!runtime.isolation) {
      resolve(false);
      return;
    }
    const socket = createConnection(
      join(dirname(runtime.isolation.socket), 'memory.sock')
    );
    socket.setTimeout(SYSTEMD_PROBE_TIMEOUT_MS);
    socket.on('connect', () => socket.end(`${line}\n`));
    socket.on('data', data => {
      resolve(data.toString('utf8').trim() === 'ok');
      socket.destroy();
    });
    socket.on('timeout', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => resolve(false));
  });

/**
 * Apply another limit only when the configured slice is still reachable.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {number} max - Requested pool ceiling
 * @param {string} launcher - Configured launcher
 * @returns {Promise<string | null>} Null if no live pool cgroup can be located.
 */
export const poolGroup = async (runtime, max, launcher) => {
  if (
    (!runtime.isolated && launcher === 'detached') ||
    process.platform !== 'linux'
  ) {
    return null;
  }
  const now = runtime.ctx.clock.now();
  if (runtime.poolGroup?.max === max && runtime.poolGroup.until > now) {
    return runtime.poolGroup.path;
  }
  let path = null;
  let broker = false;
  if (runtime.isolated) {
    path = SYSTEM_POOL;
    broker = await isolatedControl(runtime, `pool - ${max} -`);
  } else {
    const env = await withUserRuntimeDir(minimalEnv(runtime.baseEnv));
    if (runtime.flags.systemd === null) {
      runtime.flags.systemd = await systemdAvailable(env);
    }
    if (runtime.flags.systemd) {
      path = await configureUserPool(env, max);
    }
  }
  runtime.poolGroup = {
    path,
    broker,
    max,
    until: now + (path && !runtime.isolated ? 60_000 : 15_000),
  };
  return path;
};

/**
 * Set isolated controls before acknowledging that the wrapper may run.
 * @param {ExecutorRuntime} runtime - Control socket
 * @param {number} pid - Newly verified wrapper PID
 * @param {number} ceiling - Hard limit
 * @param {number} estimate - Soft limit
 * @returns {Promise<boolean>}
 * True only after the initial ceiling and soft limit have been applied.
 */
export const startIsolatedLimits = async (runtime, pid, ceiling, estimate) => {
  const dir = await jobGroup(pid);
  if (!dir || dirname(dir) !== SYSTEM_POOL) {
    return false;
  }
  return isolatedControl(
    runtime,
    `limits ${basename(dir)} ${ceiling} ${estimate}`
  );
};

/**
 * Issue a control operation only against this attempt's transient user unit.
 * @param {ExecutorRuntime} runtime - Local manager environment
 * @param {TrackedJob} item - Local attempt
 * @param {string[]} args - Verb followed by optional property assignments
 * @returns {Promise<boolean>}
 * False when the unit is unavailable or the operation is rejected.
 */
export const controlJob = async (runtime, item, [verb, ...properties]) => {
  if (!verb) {
    return false;
  }
  if (item.state.launcher === 'isolated') {
    let dir = item.state.wrapper?.group ?? null;
    if (!dir && item.pid) {
      dir = await jobGroup(item.pid.pid);
    }
    if (!dir || dirname(dir) !== SYSTEM_POOL) {
      return false;
    }
    const value = properties[0]?.split('=')[1] ?? '-';
    const op = verb === 'set-property' ? 'high' : verb;
    return isolatedControl(runtime, `${op} ${basename(dir)} ${value} -`);
  }
  if (item.state.launcher !== 'systemd') {
    return false;
  }
  const env = await withUserRuntimeDir(minimalEnv(runtime.baseEnv));
  const name = `vespiary-job-${item.id}-${item.state.attempt}.service`;
  const result = await runCommand(
    'systemctl',
    [
      '--user',
      verb,
      ...(properties.length ? ['--runtime'] : []),
      name,
      ...properties,
    ],
    { env, timeoutMs: SYSTEMD_PROBE_TIMEOUT_MS }
  );
  return result.code === 0;
};

/** Tighten a system unit while its wrapper is waiting. Older brokers
 * refuse these operations. The caller checks the resulting kernel values.
 * @param {ExecutorRuntime} runtime - Daemon
 * @param {string} dir - Verified job group
 * @param {{cores:number|null,cpuAffinity?:string}} request - CPU controls
 */
async function isolatedCpu(runtime, dir, { cores, cpuAffinity }) {
  if (dirname(dir) !== SYSTEM_POOL) {
    return;
  }
  const unit = basename(dir);
  if (cores) {
    await isolatedControl(runtime, `cpu ${unit} ${Math.round(cores * 100)} -`);
  }
  if (cpuAffinity) {
    await isolatedControl(runtime, `affinity ${unit} ${cpuAffinity} -`);
  }
}
/** @param {ExecutorRuntime} runtime - Daemon
 * @param {TrackedJob} item - Verified wrapper
 * @param {ReturnType<typeof jobCpu>} cpu - CPU settings */
export async function recordIsolatedLimits(runtime, item, cpu) {
  const dir = item.state.wrapper?.group;
  if (dir) {
    const actual = await installed(basename(dir));
    await isolatedCpu(runtime, dir, cpu);
    const report = await cpuReport(dir, cpu);
    item.limits = {
      memoryMax: actual?.memoryMax ?? null,
      tasksMax: actual?.tasksMax ?? null,
      state: actual ? 'enforced' : 'unknown',
      detached: false,
      ...report,
    };
  }
}

/** @param {TrackedJob} item - Launched job
 * @param {PidInfo|null} pid - Reported pid
 * @param {ReturnType<typeof jobCpu>} cpu - CPU settings
 * @param {{memoryMax:number|null,tasksMax:number}} requested - Configured bounds
 * @returns {Promise<NonNullable<TrackedJob['limits']>>} Readback for this attempt only */
export async function userLimits(item, pid, cpu, requested) {
  let dir = null;
  if (item.state.launcher === 'systemd' && pid) {
    dir = await jobGroup(pid.pid);
  }
  const expected = `vespiary-job-${item.id}-${item.state.attempt}.service`;
  const group = dir && basename(dir) === expected ? dir : null;
  const report = await cpuReport(group, cpu);
  const detached = item.state.launcher === 'detached';
  if (!group) {
    return { ...requested, ...report, state: 'configured', detached };
  }
  const [memoryMax, tasksMax] = await Promise.all([
    memoryCounter(group, 'memory.max'),
    memoryCounter(group, 'pids.max'),
  ]);
  return {
    memoryMax,
    tasksMax,
    ...report,
    state: memoryMax || tasksMax ? 'enforced' : 'unknown',
    detached,
  };
}
