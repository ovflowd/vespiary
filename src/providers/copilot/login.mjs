import { hash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

import { z } from 'zod';

import { writeFileAtomic, writeJsonAtomic } from '#core/atomic-write.mjs';
import { invalid } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';

import { secureEntry, secureLoginHome } from '../login-home.mjs';
import { plainText } from '../login-output.mjs';
import { COPILOT_CONFIG_FILE, GITHUB_ORIGIN } from './constants.mjs';

/** @import { LoginVerification } from '../types.d.ts' */

/**
 * @param {string | null} text - Copilot JSON with its comment header
 * @returns {Record<string, unknown>} The saved state
 */
const parseState = text => {
  try {
    return z
      .looseObject({})
      .parse(JSON.parse((text ?? '{}').replaceAll(/^[ \t]*\/\/.*$/gm, '')));
  } catch {
    return {};
  }
};

const tokenEntry = z.object({ token: z.string().trim().min(1) });
const tokens = z.record(z.string(), tokenEntry);

const githubLogin = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/);

const stagedLogin = z.object({
  loggedInUsers: z.tuple([
    z.object({
      host: z.literal(GITHUB_ORIGIN),
      login: githubLogin,
    }),
  ]),
  authTokens: tokens,
});

/**
 * A broken entry for another user must not hide an existing credential.
 *
 * @param {unknown} entries - Previous token map
 * @param {string} token - Proposed credential
 * @returns {boolean} Whether any identity already had the token
 */
const reusedToken = (entries, token) => {
  const map = z.looseObject({}).safeParse(entries);
  if (!map.success) {
    return false;
  }
  // Compare fixed-size digests and scan every entry, even after a match.
  const proposed = hash('sha256', token, 'buffer');
  let reused = false;
  for (const value of Object.values(map.data)) {
    const entry = tokenEntry.safeParse(value);
    if (entry.success) {
      const previous = hash('sha256', entry.data.token, 'buffer');
      if (timingSafeEqual(previous, proposed)) {
        reused = true;
      }
    }
  }

  return reused;
};

/**
 * Only a fresh single-user login can replace the live account. Ordinary
 * detection also accepts legacy keychain records and multi-user homes.
 *
 * @param {string} home - The live account
 * @param {string} stage - The clean login home
 * @param {string} output - CLI output
 * @param {LoginVerification} verification - Session checks
 * @returns {Promise<void>}
 */
export const installCopilotLogin = async (
  home,
  stage,
  output,
  verification
) => {
  const path = join(stage, COPILOT_CONFIG_FILE);
  const target = join(home, COPILOT_CONFIG_FILE);
  await secureEntry(stage, 'directory');
  await secureEntry(path, 'file');
  const text = await readTextFile(path);
  const result = stagedLogin.safeParse(parseState(text));
  if (!result.success || !text) {
    throw invalid('not logged in: missing Copilot token');
  }
  const {
    loggedInUsers: [user],
    authTokens,
  } = result.data;
  const key = `${user.host}:${user.login}:github`;
  const token = authTokens[key]?.token;
  const reports = plainText(output).split(/Signed in successfully as /i);
  const reported = githubLogin.safeParse(
    reports.length === 2
      ? /^([A-Za-z0-9-]{1,39})\.?[ \t]*(?:\n|$)/.exec(reports[1])?.[1]
      : undefined
  );
  const old = await readTextFile(target);
  if (
    !token ||
    Object.keys(authTokens).length !== 1 ||
    reported.data?.toLowerCase() !== user.login.toLowerCase() ||
    reusedToken(parseState(old).authTokens, token)
  ) {
    throw invalid(
      'not logged in: expected a new token for the signed-in Copilot user'
    );
  }
  const verified = await verification.verify(stage);
  if (!verified || !verification.active()) {
    return;
  }

  // The verification probe ran another CLI process. Recheck both homes
  // and ensure it tested the exact bytes we are about to install.
  await secureLoginHome(home, [COPILOT_CONFIG_FILE, 'settings.json']);
  await secureEntry(stage, 'directory');
  await secureEntry(path, 'file');
  const checked = await readTextFile(path);
  if (checked !== text) {
    throw invalid('Copilot login changed during verification');
  }
  if (verification.active()) {
    await writeFileAtomic(target, text, { mode: 0o600 });
  }
};

/**
 * Pipes cannot answer Copilot's keychain fallback prompt. Opt in only in
 * the daemon's private account home, keeping the daemon's HOME out of login.
 *
 * @param {string} home - The account's COPILOT_HOME
 * @param {string} stage - Private staging directory
 * @returns {Promise<Record<string, string>>} Login environment overrides
 */
export const prepareCopilotLogin = async (home, stage) => {
  const path = join(home, 'settings.json');
  const text = await readTextFile(path);
  let settings;
  try {
    settings = z.looseObject({}).parse(JSON.parse(text ?? '{}'));
  } catch {
    throw invalid('cannot read Copilot settings.json as a JSON object');
  }

  const prepared = { ...settings, storeTokenPlaintext: true };
  await writeJsonAtomic(path, prepared);
  await writeJsonAtomic(join(stage, 'settings.json'), prepared);

  return { HOME: stage };
};
