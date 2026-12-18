import { join } from 'node:path';

import { z } from 'zod';

import { readTextFile } from '#core/fs.mjs';

import { detectVersion } from '../detect.mjs';
import {
  COPILOT_CONFIG_FILE,
  COPILOT_DEFAULT_HOME,
  COPILOT_TOKEN_VARS,
} from './constants.mjs';

/** @import { DetectOptions, DetectResult } from '../types.d.ts' */

/**
 * Whether Copilot is signed in: a token in its environment, or a login in its
 * home. Managed logins need a portable token. Older CLIs listed users
 * under logged_in_users and could keep their tokens in a keychain.
 *
 * @param {Record<string, string> | undefined} env - The probe's environment
 * @returns {Promise<boolean | undefined>} Whether a user is signed in, or
 * undefined when the home is unknown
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

  const text = await readTextFile(join(home, COPILOT_CONFIG_FILE));
  if (!text) {
    return false;
  }

  try {
    // Copilot 1.0.128 prefixes its JSON state with two // comment lines.
    const config = z
      .looseObject({})
      .parse(JSON.parse(text.replaceAll(/^[ \t]*\/\/.*$/gm, '')));
    if ('authTokens' in config || 'loggedInUsers' in config) {
      const tokens = z
        .record(z.string(), z.object({ token: z.string() }))
        .safeParse(config.authTokens);

      return (
        tokens.success &&
        Object.values(tokens.data).some(entry => entry.token.trim().length > 0)
      );
    }

    const users = config.logged_in_users;

    return Array.isArray(users) ? users.length > 0 : false;
  } catch {
    return false;
  }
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
