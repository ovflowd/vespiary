import { unavailable } from '#core/errors.mjs';

import { credential, test } from './account-credentials.mjs';
import { setError, setCooldown, testUnsaved } from './account-health.mjs';
import { exhausted } from './account-limits.mjs';
import {
  candidates,
  choose,
  get,
  list,
  ready as accountReady,
  resolve,
  shares,
} from './account-read.mjs';
import * as terms from './account-terms.mjs';
import { announceUsable, onUsable, registerTester } from './account-usable.mjs';
import { create, markUsed, remove, update } from './account-writes.mjs';
import { bindOperations } from './utils.mjs';

/** @import { Account, AccountsDeps, PickOptions, SecretsService, ServiceDeps } from './types.d.ts' */

export {
  credential,
  credentialChange,
  storeCredential,
  test,
} from './account-credentials.mjs';
export {
  bestAccount,
  candidates,
  choose,
  get,
  getRow,
  list,
  pinnedAccount,
  ready,
  resolve,
  shares,
} from './account-read.mjs';
export { create, markUsed, remove, update } from './account-writes.mjs';

/**
 * The account a run uses, marked as used: the pinned one, else the preferred
 * or best one. A session to resume lives in its account's home, hence
 * `prefer`.
 *
 * @param {AccountsDeps} deps - The store, clock and secrets service
 * @param {string} provider - The provider
 * @param {PickOptions} [options] - A pinned or preferred account, and the
 * cooldown
 * @returns {Promise<Account | null>} The account, or null when the provider
 * has no enabled account
 */
const pick = async (deps, provider, options = {}) => {
  const account = await choose(deps, provider, options);
  const ready = await terms.loginReviewed(deps, provider, account);
  if (!ready) {
    throw unavailable('Waiting for terms acknowledgement in the dashboard');
  }
  if (account) {
    await markUsed(deps, account.id);
  }
  return account ?? null;
};

/**
 * Provider accounts (API keys, OAuth tokens, CLI logins) and how runs pick
 * one.
 *
 * @param {ServiceDeps & Pick<AccountsDeps,"paths">} deps - The store, paths, transactor and clock
 * @param {{ secrets: SecretsService }} services - The secrets service
 * @returns The accounts service
 */
export const createAccountsService = (deps, { secrets }) =>
  bindOperations(
    {
      ...deps,
      secretsService: secrets,
      testers: new Map(),
      usableListeners: new Set(),
    },
    {
      list,
      get,
      create,
      update,
      remove,
      credential,
      markUsed,
      setError,
      setCooldown,
      exhausted,
      candidates,
      shares,
      resolve,
      pick,
      ready: accountReady,
      announceUsable,
      onUsable,
      registerTester,
      test,
      testUnsaved,
    }
  );
