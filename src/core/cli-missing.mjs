import { statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

import { EXIT_CANNOT_START } from './constants.mjs';
import { defaultNodeName } from './node-name.mjs';

/**
 * Whether a direct spawn or a shell reported a missing command.
 *
 * @param {{ code: number | null, errorCode?: string }} result - Process outcome
 * @param {string} command - Actual spawn target
 * @param {NodeJS.ProcessEnv} [env] - Child environment
 * @param {string} [cwd] - Child working directory
 * @returns {boolean} Whether the executable was missing
 */
export const cliMissing = (result, command, env = process.env, cwd = '.') => {
  if (result.code !== EXIT_CANNOT_START && result.errorCode !== 'ENOENT') {
    return false;
  }
  const dirs = command.includes('/')
    ? ['']
    : (env.PATH ?? '/usr/bin:/bin').split(delimiter);
  try {
    return (
      statSync(cwd).isDirectory() &&
      dirs.every(
        dir => !statSync(resolve(cwd, dir, command), { throwIfNoEntry: false })
      )
    );
  } catch {
    return false;
  }
};

/**
 * Names the host because installing on another node will not help.
 *
 * @param {string} label - CLI or provider name
 * @param {string} [node] - Configured node name
 * @returns {string} The diagnostic
 */
export const missingCliMessage = (label, node) =>
  `${label} isn't installed on ${node || defaultNodeName()}`;
