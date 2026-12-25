import { conflict, invalid, notFound } from '#core/errors.mjs';

import { toAccount } from './account-health.mjs';
import { nextReset } from './account-limits.mjs';
import {
  checkAccounts,
  inRotation,
  preferredAccount,
  resolveAccounts,
  withShares,
} from './account-selection.mjs';
import * as terms from './account-terms.mjs';
import { rankByHeadroom } from './usage-windows.mjs';
import { toFlag } from './utils.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Account, AccountsDeps, PickOptions, ServiceDeps } from './types.d.ts' */

/**
 * Reads an `accounts` row.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The account id
 * @returns {Promise<Row>} The row
 */
export const getRow = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM accounts WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`account ${id} not found`);
  }

  return row;
};

/**
 * Lists accounts, by provider and age.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {{ provider?: string, enabled?: boolean }} [query] - Filters
 * @returns {Promise<Account[]>} The accounts
 */
export const list = async (deps, query = {}) => {
  /** @type {string[]} */
  const where = [];
  /** @type {SqlValue[]} */
  const params = [];

  if (query.provider) {
    where.push('provider = ?');
    params.push(query.provider);
  }

  if (query.enabled !== undefined) {
    where.push('enabled = ?');
    params.push(toFlag(query.enabled));
  }

  const rows = await deps.store.all(
    `SELECT * FROM accounts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY provider, created_at`,
    params
  );
  /** @type {Account[]} */
  const accounts = [];

  for (const row of rows) {
    const account = await toAccount(deps, row);

    accounts.push(account);
  }

  return accounts;
};

/**
 * An account by id, its secret replaced by whether it has one.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {string} id - The account id
 * @returns {Promise<Account>} The account
 */
export const get = async (deps, id) => {
  const row = await getRow(deps, id);

  return toAccount(deps, row);
};

/**
 * The accounts Automatic runs of a provider may use, in the order drawn by
 * weight and usage left: enabled, signed in, no recent error inside
 * `cooldownMs`, no usage limit before its reset and no usage window reported
 * full.
 *
 * @param {AccountsDeps} deps - The store, clock and secrets service
 * @param {string} provider - The provider
 * @param {{ cooldownMs?: number }} [options] - How long an error rules an
 * account out
 * @returns {Promise<Account[]>} The candidates
 */
export const candidates = async (deps, provider, options = {}) => {
  const now = deps.clock.now();
  const accounts = await list(deps, { provider, enabled: true });
  const { free } = await checkAccounts(
    deps,
    accounts.filter(inRotation),
    now,
    options
  );

  return rankByHeadroom(deps, free, now);
};

/**
 * Reads a pinned account, which must belong to the provider and be enabled.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {string} id - The pinned account id
 * @param {string} provider - The provider the run needs
 * @returns {Promise<Account>} The account
 */
export const pinnedAccount = async (deps, id, provider) => {
  const account = await get(deps, id);

  if (account.provider !== provider) {
    throw invalid(
      `account ${account.label} belongs to ${account.provider}, not ${provider}`
    );
  }

  if (!account.enabled) {
    throw conflict(`account ${account.label} is disabled`);
  }

  return account;
};

/**
 * The best account to use: `prefer` while it is a candidate, else the best
 * candidate, else, when every account is cooling down after an error, the
 * one past or nearest its usage-limit reset, then with the oldest error,
 * for legacy terms checks. Jobs and orchestrators require a usable login.
 *
 * @param {AccountsDeps} deps - The store, clock and secrets service
 * @param {string} provider - The provider
 * @param {PickOptions} options - The preferred account and cooldown
 * @returns {Promise<Account | undefined>} The account, if any is enabled
 */
export const bestAccount = async (deps, provider, options) => {
  const free = await candidates(deps, provider, options);
  const ranked = await terms.preferReviewed(deps, free);
  if (ranked.length) {
    return preferredAccount(ranked, options);
  }

  const enabled = await list(deps, { provider, enabled: true });
  return nextReset(enabled.filter(inRotation), deps.clock.now());
};

/** @param {AccountsDeps} deps - Store
 * @param {string} provider - Provider
 * @param {string|null} pinned - Job pin
 * @param {boolean} [recordUse] - False during availability checks
 */
export const ready = (deps, provider, pinned, recordUse = true) =>
  terms.accountReady(deps, provider, { pinned, recordUse }, bestAccount);

/** @param {AccountsDeps} deps - Local logins
 * @param {string} provider - Provider
 * @param {PickOptions} [options] - Selection
 */
export async function resolve(deps, provider, options = {}) {
  const all = await list(deps, { provider });
  return resolveAccounts(deps, provider, options, all);
}

/** List accounts with their part of the next Automatic runs.
 * @param {AccountsDeps} deps - Local logins
 * @param {{provider?:string}} [query] - Filter
 */
export async function shares(deps, query) {
  const all = await list(deps, query);
  return withShares(deps, all);
}

/** @param {AccountsDeps} deps - Local logins
 * @param {string} provider - Provider
 * @param {PickOptions} options - Selection
 */
export async function choose(deps, provider, options) {
  if (!options.availableOnly && !options.accountFailover) {
    return options.pinned
      ? pinnedAccount(deps, options.pinned, provider)
      : bestAccount(deps, provider, options);
  }
  const selection = await resolve(deps, provider, options);
  if (selection.reason) {
    throw conflict(selection.reason);
  }
  return selection.account;
}
