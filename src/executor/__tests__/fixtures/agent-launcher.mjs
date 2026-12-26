/** @import { ChildProcess } from 'child_process' */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
/** @import {Socket} from 'node:net' */
/** @import {SpawnOptions} from 'node:child_process' */

// Preserve the two path representations exercised by the launch tests.
export const LAUNCHER_ENTRY = join(
  import.meta.dirname,
  'agent-launcher-entry.mjs'
);
export const LAUNCHER_PATHNAME = new URL(
  './agent-launcher-entry.mjs',
  import.meta.url
).pathname;

/** Pass the accepted socket to the launcher. The caller owns both handles.
 * @param {Socket} connection - Launcher request
 * @param {string[]} args - Entry point and launcher arguments
 * @param {number|'ignore'|'inherit'} stderr - Log destination
 * @param {Pick<SpawnOptions,'env'|'detached'>} [options] - Process isolation
 * @returns {ChildProcess}
 */
export const spawnLauncher = (connection, args, stderr, options = {}) =>
  spawn(process.execPath, args, {
    stdio: [connection, 'ignore', stderr],
    ...options,
  });
