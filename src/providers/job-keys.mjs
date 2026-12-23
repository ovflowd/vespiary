import { join } from 'node:path';

import { readTextFile } from '#core/fs.mjs';

import { CONFIG_FOLDERS, LOGIN_FILE_MAX_BYTES } from './constants.mjs';
import { listProviders } from './registry.mjs';

/** @import { ProviderAdapter } from './types.d.ts' */

/** A named token or key in a login file. Copilot's has comments, so not every
 * one is valid JSON. */
const LOGIN_VALUE =
  /"[^"\\]{0,64}(?:token|key|secret)[^"\\]{0,64}"\s*:\s*"([^"\\\s]{20,8192})"/gi;

/** More than any CLI keeps. A job can write its copy of the file. */
const MAX_LOGIN_VALUES = 20;

/**
 * The keys a run gets in its environment: those of its provider and Vespiary's
 * token. For a CLI's own login, the variable names a folder, which is no key.
 *
 * @param {Record<string, string | undefined>} [env] - The run's environment
 * @returns {(string | undefined)[]} The keys
 */
export const environmentKeys = (env = {}) =>
  [
    'VESPIARY_TOKEN',
    ...listProviders().flatMap(adapter => adapter.credentialEnv),
  ]
    .filter(name => !Object.hasOwn(CONFIG_FOLDERS, name))
    .map(name => env[name]);

/**
 * The tokens of the login a run's CLI uses.
 *
 * @param {Record<string, string | undefined>} [env] - The run's environment
 * @param {Partial<ProviderAdapter> | null} [adapter] - Its provider
 * @returns {Promise<string[]>} The tokens now, none when it uses no login
 */
export const loginKeys = async (env = {}, adapter = null) => {
  const name = adapter?.credentialEnv?.find(key =>
    Object.hasOwn(CONFIG_FOLDERS, key)
  );
  const home =
    name && (env[name] ?? (env.HOME && join(env.HOME, CONFIG_FOLDERS[name])));
  if (!home) {
    return [];
  }
  const keys = [];
  for (const file of adapter?.loginFiles ?? []) {
    const text = await readTextFile(join(home, file), {
      maxBytes: LOGIN_FILE_MAX_BYTES,
    }).catch(() => null);
    keys.push(...(text ?? '').matchAll(LOGIN_VALUE).map(([, value]) => value));
  }
  return keys.slice(0, MAX_LOGIN_VALUES);
};
