import { constants } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

import { isAccessible } from '#core/fs.mjs';
import { runCommand } from '#core/process.mjs';

import { VERSION_TIMEOUT_MS } from './constants.mjs';

/**
 * Whether a file exists and this process may execute it.
 *
 * @param {string} path - The file
 * @returns {Promise<boolean>} True when it is executable
 */
const isExecutable = async path => {
  const accessible = await isAccessible(path, constants.X_OK);
  if (!accessible) {
    return false;
  }

  try {
    const info = await stat(path);

    return info.isFile();
  } catch {
    return false;
  }
};

/**
 * The first executable named `name` on `PATH`, or `name` itself when it
 * contains a slash and is executable.
 *
 * @param {string} name - The command name or path
 * @param {NodeJS.ProcessEnv} env - The environment whose PATH is searched
 * @returns {Promise<string | null>} The executable's path, or null
 */
export const which = async (name, env) => {
  const candidates = name.includes('/')
    ? [name]
    : (env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map(dir => join(dir, name));

  for (const candidate of candidates) {
    const found = await isExecutable(candidate);

    if (found) {
      return candidate;
    }
  }

  return null;
};

/**
 * The Node.js binary a unit should start: the first `node` on PATH that is
 * a link to the running binary, so a Node.js update that switches the link
 * reaches the unit at its next start, else the running binary itself.
 *
 * @param {NodeJS.ProcessEnv} env - The environment whose PATH is searched
 * @param {string} [node] - Another binary than the running one, links resolved
 * @returns {Promise<string>} The binary
 */
export const stableNodePath = async (env, node = process.execPath) => {
  const dirs = (env.PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir));

  for (const dir of dirs) {
    const candidate = join(dir, 'node');
    let real;

    try {
      real = await realpath(candidate);
    } catch {
      continue;
    }

    if (real === node && candidate !== real) {
      return candidate;
    }
  }

  return node;
};

/**
 * The first line `<binary> --version` prints.
 *
 * @param {string} binary - The executable
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<string | null>} The version line, or null when it fails
 */
export const versionOf = async (binary, env) => {
  const result = await runCommand(binary, ['--version'], {
    env,
    timeoutMs: VERSION_TIMEOUT_MS,
  });

  if (result.code !== 0) {
    return null;
  }

  return (result.stdout || result.stderr).trim().split('\n')[0] ?? null;
};
