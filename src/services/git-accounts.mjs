import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import {
  accountCreate,
  accountUpdate,
  toAccount,
  changed,
  findAccountRow,
  clearDefaults,
} from './git-records.mjs';
import { forgetIntegration } from './integration-cache.mjs';
import { refToId } from './secrets.mjs';
import { parseInput, toFlag, toJson } from './utils.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   GitAccountRecord,
 *   GitCheck,
 *   GitMapping,
 *   GitProfileRecord,
 * } from '#git/types.d.ts'
 */
/** @import { SecretsService, ServiceDeps } from './types.d.ts' */

/**
 * Lists the accounts, by label.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<GitAccountRecord[]>} The accounts
 */
export const listAccounts = async ({ store }) => {
  const rows = await store.all('SELECT * FROM git_accounts ORDER BY label');

  return rows.map(toAccount);
};

/**
 * Reads an account by id or label.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrLabel - Its id or label
 * @param {{idOnly?:boolean}} [options] - Require an account ID
 * @returns {Promise<GitAccountRecord>} The account
 */
export const getAccount = async (deps, idOrLabel, options) => {
  const row = await (options?.idOnly
    ? deps.store.get('SELECT * FROM git_accounts WHERE id = ?', [idOrLabel])
    : findAccountRow(deps, idOrLabel));
  if (!row) {
    throw notFound(`git account ${idOrLabel} not found`);
  }

  return toAccount(row);
};

/**
 * The default account of a host, if any.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} host - The host
 * @returns {Promise<GitAccountRecord | null>} The account
 */
export const defaultAccount = async ({ store }, host) => {
  const row = await store.get(
    'SELECT * FROM git_accounts WHERE host = ? AND is_default = 1',
    [host]
  );

  return row ? toAccount(row) : null;
};

/**
 * Adds an account; its secret goes to the secrets table.
 *
 * @param {ServiceDeps & { secretsService: SecretsService }} deps - The store,
 * transactor, clock and secrets
 * @param {import('zod').input<typeof accountCreate>} input - The account
 * @returns {Promise<GitAccountRecord>} The account
 */
export const createAccount = async (deps, input) => {
  const data = parseInput(accountCreate, input, 'git account');
  const id = newId(ID_PREFIX.gitAccount);
  const now = deps.clock.now();
  const existing = await findAccountRow(deps, data.label);
  if (existing) {
    throw conflict(`git account ${data.label} already exists`);
  }

  await deps.tx.run(async () => {
    const secret = await deps.secretsService.create({
      kind: `git-${data.method}`,
      label: `git account ${data.label}`,
      value: /** @type {string} */ (data.secret),
    });
    await deps.store.run(
      `INSERT INTO git_accounts (id, label, host, host_type, api_url, method, username, secret_ref, app_id,
         client_id, public_key, is_default, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.label,
        data.host,
        data.hostType,
        data.apiUrl,
        data.method,
        data.username,
        secret.ref,
        data.appId,
        data.clientId,
        data.publicKey,
        toFlag(data.isDefault),
        data.expiresAt,
        now,
        now,
      ]
    );
    if (data.isDefault) {
      await clearDefaults(deps, 'git_accounts', { id, host: data.host });
    }

    await changed(deps, 'account', id);
  });

  return getAccount(deps, id);
};

/**
 * Changes an account; a new secret replaces the stored one in place.
 *
 * @param {ServiceDeps & { secretsService: SecretsService }} deps - The store,
 * transactor, clock and secrets
 * @param {string} idOrLabel - The account
 * @param {import('zod').input<typeof accountUpdate>} patch - What changes
 * @returns {Promise<GitAccountRecord>} The account
 */
export const updateAccount = async (deps, idOrLabel, patch) => {
  const data = parseInput(accountUpdate, patch, 'git account change');
  const account = await getAccount(deps, idOrLabel);
  if (data.secret !== undefined) {
    if (account.secretRef) {
      await deps.secretsService.update(refToId(account.secretRef), data.secret);
    }
  }

  /** @type {Record<string, SqlValue | undefined>} */
  const columns = {
    label: data.label,
    api_url: data.apiUrl,
    username: data.username,
    client_id: data.clientId,
    expires_at: data.expiresAt,
    is_default:
      data.isDefault === undefined ? undefined : toFlag(data.isDefault),
    // A new secret makes the last test's result stale.
    last_check: data.secret === undefined ? undefined : null,
  };
  const set = Object.entries(columns).filter(
    ([, value]) => value !== undefined
  );
  await deps.tx.run(async () => {
    await deps.store.run(
      `UPDATE git_accounts SET ${[...set.map(([key]) => `${key} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`,
      [
        ...set.map(([, value]) => /** @type {SqlValue} */ (value)),
        deps.clock.now(),
        account.id,
      ]
    );
    if (data.isDefault) {
      await clearDefaults(deps, 'git_accounts', account);
    }

    // The repository listing is what the old credential, host or App
    // reached.
    if (
      data.secret !== undefined ||
      data.apiUrl !== undefined ||
      data.username !== undefined ||
      data.clientId !== undefined
    ) {
      await forgetIntegration(deps, account.id);
    }

    await changed(deps, 'account', account.id);
  });

  return getAccount(deps, account.id);
};

/**
 * Stores the result of an account's test, and the expiry the host reported.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The account
 * @param {{ check: GitCheck, expiresAt?: number | null }} result - The check
 * @returns {Promise<void>}
 */
export const recordAccountCheck = async (deps, id, { check, expiresAt }) => {
  await deps.tx.run(async () => {
    await deps.store.run(
      expiresAt === undefined
        ? 'UPDATE git_accounts SET last_check = ? WHERE id = ?'
        : 'UPDATE git_accounts SET last_check = ?, expires_at = ? WHERE id = ?',
      expiresAt === undefined
        ? [toJson(check), id]
        : [toJson(check), expiresAt, id]
    );
    await changed(deps, 'account', id);
  });
};

/**
 * Removes an account and its secret. Refused while a mapping, a profile or
 * a GitHub runner pool uses it.
 *
 * @param {ServiceDeps & { secretsService: SecretsService }} deps - The store,
 * transactor and secrets
 * @param {string} idOrLabel - The account
 * @param {{idOnly?:boolean}} [options] - Require an account ID
 * @returns {Promise<void>}
 */
export const removeAccount = async (deps, idOrLabel, options) => {
  const account = await getAccount(deps, idOrLabel, options);
  const used = await deps.store.get(
    `SELECT (SELECT COUNT(*) FROM git_mappings WHERE account_id = ?) AS mappings,
       (SELECT COUNT(*) FROM git_profiles WHERE account_id = ?) AS profiles`,
    [account.id, account.id]
  );
  if (Number(used?.mappings) > 0 || Number(used?.profiles) > 0) {
    throw conflict(
      `git account ${account.label} is used by ${used?.mappings} mappings and ${used?.profiles} profiles`
    );
  }

  // Pools keep the account's id in their options' JSON.
  const pools = await deps.store.all(
    "SELECT name FROM runner_pools WHERE kind = 'github' AND options LIKE ?",
    [`%"account":${JSON.stringify(account.id)}%`]
  );
  if (pools.length > 0) {
    throw conflict(
      `git account ${account.label} is used by runner pool(s) ${pools.map(row => row.name).join(', ')}`
    );
  }

  await deps.tx.run(async () => {
    await deps.store.run('DELETE FROM git_accounts WHERE id = ?', [account.id]);
    await forgetIntegration(deps, account.id);
    await changed(deps, 'account', account.id);
  });
  if (account.secretRef) {
    await deps.secretsService.remove(refToId(account.secretRef));
  }
};
