import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, stat } from 'node:fs/promises';

import { limitsSchema } from '#config/sections/system.mjs';
import { VespiaryError } from '#core/errors.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';

import {
  SYSTEMD_PROBE_TIMEOUT_MS,
  SYSTEMD_RUN_FLAGS,
  SYSTEMD_RUN_TIMEOUT_MS,
} from './constants.mjs';
import { supportedProperties } from './controls.mjs';
import { unitLimits } from './limits.mjs';

/** @import { LaunchRequest, LaunchResult } from './types.d.ts' */

/**
 * The transient unit a job's wrapper runs in under systemd.
 *
 * @param {string} jobId - The job
 * @returns {string} The unit name
 */
export const unitName = jobId => `vespiary-job-${jobId}`;

/**
 * `env` with `XDG_RUNTIME_DIR` set to `/run/user/<uid>` when it is missing and
 * that directory exists. A daemon run by a system unit has no login session, so
 * without this `systemctl --user` cannot find the (lingering) user manager.
 *
 * @param {Record<string, string>} env - The environment to complete
 * @returns {Promise<Record<string, string>>} `env`, or a copy with the runtime
 * directory
 */
export const withUserRuntimeDir = async env => {
  if (env.XDG_RUNTIME_DIR || typeof process.getuid !== 'function') {
    return env;
  }

  const dir = `/run/user/${process.getuid()}`;
  try {
    const info = await stat(dir);

    return info.isDirectory() ? { ...env, XDG_RUNTIME_DIR: dir } : env;
  } catch {
    return env;
  }
};

/**
 * Whether a user service manager is reachable (systemd-run --user would work).
 *
 * @param {Record<string, string>} env - The environment systemd-run would get
 * @returns {Promise<boolean>} True when both systemd-run and the user manager
 * answer
 */
export const systemdAvailable = async env => {
  if (process.platform !== 'linux') {
    return false;
  }

  const options = { env, timeoutMs: SYSTEMD_PROBE_TIMEOUT_MS };
  const which = await runCommand('systemd-run', ['--version'], options);
  if (which.code !== 0) {
    return false;
  }

  const manager = await runCommand(
    'systemctl',
    ['--user', 'show-environment'],
    options
  );

  return manager.code === 0;
};

/**
 * Starts the wrapper as a transient user unit: cgroup accounting, and it
 * survives a daemon restart under any KillMode.
 *
 * @param {LaunchRequest} request - The wrapper to start
 * @param {string[]} argv - Its command line
 * @returns {Promise<LaunchResult>} The unit; systemd-run does not report the
 * pid
 */
const launchUnit = async (request, argv) => {
  const unit = unitName(
    request.attempt ? `${request.jobId}-${request.attempt}` : request.jobId
  );
  let properties = request.properties;
  if (!properties) {
    properties = await supportedProperties(
      request.env,
      request.limits ?? limitsSchema.parse({})
    );
  }
  const setenv = Object.keys(request.env).map(
    name => `${SYSTEMD_RUN_FLAGS.setenv}=${name}`
  );
  const result = await runCommand(
    'systemd-run',
    [
      SYSTEMD_RUN_FLAGS.user,
      SYSTEMD_RUN_FLAGS.unit,
      unit,
      SYSTEMD_RUN_FLAGS.collect,
      SYSTEMD_RUN_FLAGS.quiet,
      `${SYSTEMD_RUN_FLAGS.workingDirectory}=${request.cwd}`,
      ...(request.slice ? [`--slice=${request.slice}`] : []),
      ...(request.memoryHigh &&
      properties.some(property => property.startsWith('MemoryMax='))
        ? [`--property=MemoryHigh=${request.memoryHigh}`]
        : []),
      ...properties
        .filter(property => unitLimits(request.limits).includes(property))
        .map(property => `--property=${property}`),
      ...setenv,
      '--',
      ...argv,
    ],
    { env: request.env, timeoutMs: SYSTEMD_RUN_TIMEOUT_MS }
  );
  if (result.code !== 0) {
    throw new VespiaryError(
      'E_UNAVAILABLE',
      `systemd-run failed: ${commandFailure(result)}`
    );
  }

  return { launcher: 'systemd', pid: null, unit };
};

/**
 * Starts the wrapper as a detached process in its own session and process
 * group, logging to `request.logFile`.
 *
 * @param {LaunchRequest} request - The wrapper to start
 * @param {string} command - Its executable
 * @param {string[]} args - Its arguments
 * @returns {Promise<LaunchResult>} The wrapper's pid
 */
const launchDetached = async (request, command, args) => {
  await using log = await open(request.logFile, 'a', 0o600);
  const child = spawn(command, args, {
    cwd: request.cwd,
    env: request.env,
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await once(child, 'spawn');
  child.unref();

  return { launcher: 'detached', pid: child.pid ?? null, unit: null };
};

/**
 * Starts the exec wrapper so it outlives the daemon.
 *
 * @param {LaunchRequest} request - The wrapper to start and how
 * @returns {Promise<LaunchResult>} The launcher used, and the pid or unit it
 * gave
 */
export const launchWrapper = async request => {
  const [command, ...args] = request.argv;
  if (!command) {
    throw new TypeError('empty wrapper command');
  }

  if (request.launcher === 'systemd') {
    return launchUnit(request, request.argv);
  }

  return launchDetached(request, command, args);
};
