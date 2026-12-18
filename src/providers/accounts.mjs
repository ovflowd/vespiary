import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { ACCOUNT_HOME_MODE, ACCOUNT_ID_PATTERN } from './constants.mjs';

/** @import { Account, AccountsService } from '#services/types.d.ts' */
/** @import { AccountCredential } from './types.d.ts' */

/**
 * Per-account config directory for CLIs that keep their login in a home
 * directory (CODEX_HOME, GROK_HOME, COPILOT_HOME, CLAUDE_CONFIG_DIR). `vespiary
 * accounts add <provider> --cli-login` points the CLI's login at it.
 *
 * @param {string} vespiaryHome - VESPIARY_HOME
 * @param {string} accountId - The account, checked to be safe as a path segment
 * @returns {string} The account's home directory
 */
export const accountHome = (vespiaryHome, accountId) => {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new TypeError(`unsafe account id ${JSON.stringify(accountId)}`);
  }

  return join(vespiaryHome, 'accounts', accountId);
};

/**
 * What a provider build needs of a picked account: its credential (null for
 * cli_login) and its home, created 0700.
 *
 * @param {AccountsService} accounts - The accounts service holding the secret
 * @param {string} vespiaryHome - VESPIARY_HOME
 * @param {Account} account - The account picked for the run
 * @returns {Promise<AccountCredential>} The credential and home of the account
 */
export const accountCredential = async (accounts, vespiaryHome, account) => {
  const secret = await accounts.credential(account.id);
  const home = accountHome(vespiaryHome, account.id);
  await mkdir(home, { recursive: true, mode: ACCOUNT_HOME_MODE });

  return { id: account.id, authKind: account.authKind, secret, home };
};
