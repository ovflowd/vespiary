import { lstat, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readTextFile, writeFileAtomic } from '#core/fs.mjs';
import { GROK_CONFIG_FILE } from '#providers/grok/constants.mjs';

import { ACCOUNT_DIR, LOGIN_FILE_MAX_BYTES } from './constants.mjs';

/** @import { WrapperRun } from './types.d.ts' */

/**
 * Stage the lent login after setup, so the provider can write its config
 * without a writable mount outside scratch. Grok also needs the generated
 * MCP config. Only login files can return through the normal lending checks.
 *
 * @param {WrapperRun} run - Current attempt
 * @returns {Promise<()=>Promise<void>>} Save refreshed credentials
 */
export const stageReviewAccount = async ({
  files,
  env,
  adapter,
  spec,
  mode,
}) => {
  const home = join(files.dir, ACCOUNT_DIR);
  const target = await mkdtemp(join(files.scratch, 'account-'));
  const logins = adapter?.loginFiles ?? [];
  const names =
    spec.provider === 'grok' ? [...logins, GROK_CONFIG_FILE] : logins;
  const options = { maxBytes: LOGIN_FILE_MAX_BYTES };
  for (const name of names) {
    const text = await readTextFile(join(home, name), options);
    if (text !== null) {
      await writeFile(join(target, name), text, { flag: 'wx', mode: 0o600 });
    }
  }
  for (const key of adapter?.credentialEnv ?? []) {
    if (env[key] === home) {
      env[key] = target;
    }
  }
  return async () => {
    const stat = await lstat(target);
    if (!stat.isDirectory() || adapter?.refreshesLogin === false) {
      return;
    }
    for (const name of logins) {
      const text = await readTextFile(join(target, name), options);
      if (text !== null) {
        await writeFileAtomic(join(home, name), text, { mode });
      }
    }
  };
};
