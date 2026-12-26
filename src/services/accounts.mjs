import { unavailable } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';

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

/** @import { Account, AccountsDeps, PickOptions, SecretsService, ServiceDeps, BoundOperations } from './types.d.ts' */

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
 * @returns {BoundOperations<{ list: typeof list, get: typeof get, create:
 * typeof create, update: typeof update, remove: typeof remove, credential:
 * typeof credential, markUsed: typeof markUsed, setError: typeof setError,
 * setCooldown: typeof setCooldown, exhausted: typeof exhausted, candidates:
 * typeof candidates, shares: typeof shares, resolve: typeof resolve, pick:
 * typeof pick, ready: typeof accountReady, announceUsable: typeof
 * announceUsable, onUsable: typeof onUsable, registerTester: typeof
 * registerTester, test: typeof test, testUnsaved: typeof testUnsaved }>} The account operations bound to these
 * dependencies.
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
