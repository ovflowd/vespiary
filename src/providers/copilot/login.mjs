import { join } from 'node:path';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { readTextFile, writeJsonAtomic } from '#core/fs.mjs';

/**
 * Pipes cannot answer Copilot's keychain fallback prompt. Opt in only in
 * the daemon's private account home, keeping the daemon's HOME out of login.
 *
 * @param {string} home - The account's COPILOT_HOME
 * @returns {Promise<Record<string, string>>} Login environment overrides
 */
export const prepareCopilotLogin = async home => {
  const path = join(home, 'settings.json');
  const text = await readTextFile(path);
  let settings;
  try {
    settings = z.looseObject({}).parse(JSON.parse(text ?? '{}'));
  } catch {
    throw invalid('cannot read Copilot settings.json as a JSON object');
  }

  await writeJsonAtomic(path, { ...settings, storeTokenPlaintext: true });

  return { HOME: home };
};
