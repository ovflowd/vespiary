import { stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { commandFailure, runCommand } from '#core/process.mjs';

import { LINGER_DIR, SOCKET_UNIT, UNIT_NAME } from './constants.mjs';
/**
 * @import { ServiceScope, SystemctlResult } from './types.d.ts'
 */

/**
 * Runs `systemctl` steps in order, stopping at the first failure.
 *
 * @param {string[][]} steps - The arguments of each call
 * @param {NodeJS.ProcessEnv} env - The environment systemctl runs in
 * @returns {Promise<SystemctlResult>} The steps run, and the failure if any
 */
export const runSystemctl = async (steps, env) => {
  /** @type {string[]} */
  const done = [];

  for (const args of steps) {
    const result = await runCommand('systemctl', args, { env });

    done.push(`systemctl ${args.join(' ')}`);

    if (result.code !== 0) {
      return { ok: false, steps: done, detail: commandFailure(result) };
    }
  }

  return { ok: true, steps: done };
};

/**
 * The steps that start the daemon behind vespiary.socket. A new or changed
 * socket can only bind once the daemon lets go of the address, so the daemon
 * stops first; otherwise the socket stays up and only the daemon restarts.
 *
 * @param {string[]} scopeArgs - `--user` or nothing
 * @param {{ socketChanged: boolean, restart: boolean }} changes - Which
 * units changed
 * @returns {string[][]} The systemctl calls
 */
export const socketStartSteps = (scopeArgs, { socketChanged, restart }) => {
  if (socketChanged) {
    return [
      [...scopeArgs, 'stop', UNIT_NAME],
      [...scopeArgs, 'restart', SOCKET_UNIT],
      [...scopeArgs, 'start', UNIT_NAME],
    ];
  }

  return [
    [...scopeArgs, 'start', SOCKET_UNIT],
    [...scopeArgs, restart ? 'restart' : 'start', UNIT_NAME],
  ];
};

/**
 * Enables (and starts or restarts) the daemon unit and its socket.
 *
 * @param
 * {{ scope: ServiceScope, start: boolean, restart: boolean, socketFile: 'created' | 'updated' | 'unchanged' | null, env: NodeJS.ProcessEnv }}
 * options - The scope, whether to start it, whether the service changed,
 * what happened to the socket unit (null: there is none) and the environment
 * @returns {Promise<SystemctlResult>} What systemctl did
 */
export const enableUnit = ({ scope, start, restart, socketFile, env }) => {
  const scopeArgs = scope === 'user' ? ['--user'] : [];
  const units = socketFile ? [SOCKET_UNIT, UNIT_NAME] : [UNIT_NAME];
  const steps = [
    [...scopeArgs, 'daemon-reload'],
    [...scopeArgs, 'enable', ...units],
  ];

  if (start && !socketFile) {
    steps.push([...scopeArgs, restart ? 'restart' : 'start', UNIT_NAME]);
  } else if (start) {
    steps.push(
      ...socketStartSteps(scopeArgs, {
        socketChanged: socketFile !== 'unchanged',
        restart,
      })
    );
  }

  return runSystemctl(steps, env);
};

/**
 * The hint about lingering: a user service stops at logout without it.
 *
 * @returns {Promise<string[]>} The hint, or none when lingering is on
 */
export const lingerHints = async () => {
  const name = userInfo().username;

  try {
    await stat(join(LINGER_DIR, name));

    return [];
  } catch {
    return [
      `user services stop when you log out; to keep Vespiary running, have an admin run: loginctl enable-linger ${name}`,
    ];
  }
};
