import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isNotFound } from '#core/file-entry.mjs';
import { accountHome } from '#providers/accounts.mjs';

/** @import { ProviderAdapter } from '#providers/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */

/**
 * When an account's CLI login was last written: the newest change of its
 * provider's login files in the account home, null when none exists yet. Only
 * a `cli_login` account keeps its login there; any other kind, or a provider
 * whose CLI keeps it elsewhere, counts as signed in from the start (0), since
 * there is nothing to wait for.
 *
 * @param {string} home - Vespiary's home
 * @param {ProviderAdapter} adapter - The account's provider
 * @param {Account} account - The account
 * @returns {Promise<number | null>} The newest change, or null when it is not
 * signed in
 */
export const loginStamp = async (home, adapter, account) => {
  if (account.authKind !== 'cli_login' || adapter.loginFiles.length === 0) {
    return 0;
  }

  const dir = accountHome(home, account.id);
  let newest = null;
  for (const name of adapter.loginFiles) {
    try {
      const info = await stat(join(dir, name));
      newest = Math.max(newest ?? 0, info.mtimeMs);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
  }

  return newest;
};
