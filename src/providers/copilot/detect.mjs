import { join } from 'node:path';

import { readJsonFile } from '#core/fs.mjs';

import { detectVersion } from '../detect.mjs';
import {
  COPILOT_CONFIG_FILE,
  COPILOT_DEFAULT_HOME,
  COPILOT_TOKEN_VARS,
} from './constants.mjs';

/** @import { DetectOptions, DetectResult } from '../types.d.ts' */

/**
 * Whether Copilot is signed in: a token in its environment, or a login in its
 * home. Copilot has no login status command; its `config.json` lists the
 * signed-in users (`logged_in_users`), whether their tokens sit in it or in the
 * system keychain.
 *
 * @param {Record<string, string> | undefined} env - The probe's environment
 * @returns {Promise<boolean | undefined>} Whether a user is signed in, or
 * undefined when the home or the file's shape is unknown
 */
const signedIn = async env => {
  if (COPILOT_TOKEN_VARS.some(name => env?.[name])) {
    return true;
  }

  const home =
    env?.COPILOT_HOME ??
    (env?.HOME ? join(env.HOME, COPILOT_DEFAULT_HOME) : null);
  if (!home) {
    return undefined;
  }

  /** @type {Record<string, unknown> | null} */
  const config = await readJsonFile(join(home, COPILOT_CONFIG_FILE));
  if (config === null) {
    return false;
  }

  const users = config.logged_in_users;

  return Array.isArray(users) ? users.length > 0 : undefined;
};

/**
 * Detects the Copilot CLI and whether its home is signed in.
 *
 * @param {DetectOptions} opts - Command, settings and environment
 * @returns {Promise<DetectResult>} What was found
 */
export const detectCopilot = async opts => {
  const command = opts.command ?? opts.settings?.command ?? 'copilot';
  const found = await detectVersion(command, opts.env);
  if (!found.installed) {
    return found;
  }

  const authenticated = await signedIn(opts.env);

  return authenticated === undefined ? found : { ...found, authenticated };
};
