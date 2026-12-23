import { runCommand } from '#core/process.mjs';

import { COMMAND_PROBE_TIMEOUT_MS } from './constants.mjs';

/**
 * The uid of a user name.
 *
 * @param {string} user - The user name
 * @returns {Promise<number | null>} The uid, or null when there is no such user
 */
export const userId = async user => {
  const result = await runCommand('id', ['-u', '--', user], {
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
  const uid = Number(result.stdout.trim());

  return result.code === 0 && Number.isInteger(uid) ? uid : null;
};
