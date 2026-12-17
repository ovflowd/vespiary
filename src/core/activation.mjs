import { z } from 'zod';

import { invalid } from './errors.mjs';

/** The first descriptor systemd passes (SD_LISTEN_FDS_START). */
export const LISTEN_FDS_START = 3;

/** The variables of the sd_listen_fds protocol. */
const LISTEN_VARS = ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES'];

const listenEnvSchema = z.object({
  pid: z.coerce.number().int().positive(),
  count: z.coerce.number().int().min(0).max(64),
});

/**
 * Removes the sd_listen_fds variables, so no process the daemon starts sees
 * a socket list meant for the daemon alone.
 *
 * @param {NodeJS.ProcessEnv} env - The environment to clear
 * @returns {void}
 */
export const clearListenEnv = env => {
  for (const name of LISTEN_VARS) {
    delete env[name];
  }
};

/**
 * The listening sockets systemd passed this process (vespiary.socket), by
 * the sd_listen_fds protocol: descriptors 3 and up, when LISTEN_PID names
 * this process. A list meant for another process (one inherited from a
 * parent that never cleared it) is ignored. The variables are always removed,
 * like `sd_listen_fds(1)` does.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, cleared of the variables
 * @param {number} [pid] - This process's pid
 * @returns {number[]} The descriptors, empty when there are none
 */
export const takeListenFds = (env, pid = process.pid) => {
  const { LISTEN_PID: owner, LISTEN_FDS: count } = env;

  clearListenEnv(env);

  if (owner === undefined || count === undefined) {
    return [];
  }

  const parsed = listenEnvSchema.safeParse({ pid: owner, count });

  if (!parsed.success) {
    throw invalid(
      `systemd passed an unreadable socket list (LISTEN_PID=${owner}, LISTEN_FDS=${count})`
    );
  }

  if (parsed.data.pid !== pid) {
    return [];
  }

  return Array.from(
    { length: parsed.data.count },
    (_, index) => LISTEN_FDS_START + index
  );
};
