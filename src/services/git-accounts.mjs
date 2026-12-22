import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { scrubRecord, scrubText } from '#core/scrub.mjs';
import { redactUrl } from '#core/url.mjs';
import { knownSecrets } from '#git/known-secrets.mjs';

import { classifyFailure } from './account-failure.mjs';
import {
  accountCreate,
  accountUpdate,
  toAccount,
  changed,
  findAccountRow,
  clearDefaults,
  CHECK_VERSION,
} from './git-records.mjs';
import { forgetIntegration } from './integration-cache.mjs';
import { decrypt, refToId } from './secrets.mjs';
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

/** @typedef {ServiceDeps & { secretsService: SecretsService }} AccountDeps */

/**
 * Keep the fixed status enum intact even for a short test credential.
 *
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Owner of the check
 * @param {GitCheck} check - Host result
 * @returns {Promise<GitCheck>} The masked check
 */
const maskCheck = async (deps, account, check) => {
  const secret = await deps.secretsService.resolve(account.secretRef);
  const { status, at, ...fields } = check;
  fields.detail = redactUrl(fields.detail);
  return {
    status,
    at,
    ...scrubRecord(fields, ...knownSecrets(account, secret)),
  };
};

/**
 * @param {AccountDeps} deps - Services
 * @param {Row} row - Stored account
 * @returns {Promise<GitAccountRecord>} The account with its check masked
 */
const readAccount = async (deps, row) => {
  const account = toAccount(row);
  if (account.lastCheck) {
    account.lastCheck = await maskCheck(deps, account, account.lastCheck);
    if (account.lastCheck.status === 'fail') {
      account.lastErrorClass = classifyFailure(account.lastCheck.detail);
    }
  }
  return account;
};

/**
 * Lists the accounts, by label.
 *
 * @param {AccountDeps} deps - The store
 * @returns {Promise<GitAccountRecord[]>} The accounts
 */
export const listAccounts = async deps => {
  const rows = await deps.store.all(
    'SELECT * FROM git_accounts ORDER BY label'
  );

  return Promise.all(rows.map(row => readAccount(deps, row)));
};

/**
 * Reads an account by id or label.
 *
 * @param {AccountDeps} deps - The store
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

  return readAccount(deps, row);
};

/**
 * The default account of a host, if any.
 *
 * @param {AccountDeps} deps - The store
 * @param {string} host - The host
 * @returns {Promise<GitAccountRecord | null>} The account
 */
export const defaultAccount = async (deps, host) => {
  const row = await deps.store.get(
    'SELECT * FROM git_accounts WHERE host = ? AND is_default = 1',
    [host]
  );

  return row ? readAccount(deps, row) : null;
};

/**
 * Adds an account; its secret goes to the secrets table.
 *
 * @param {AccountDeps} deps - The store,
 * transactor, clock and secrets
 * @param {import('zod').input<typeof accountCreate>} input - The account
 * @param {import('#src/githosts/types.d.ts').Connection} [connection] - Verified grant state
 * @returns {Promise<GitAccountRecord>} The account
 */
export const createAccount = async (deps, input, connection) => {
  const data = parseInput(accountCreate, input, 'git account');
  const isDefault =
    data.isDefault && !Object.keys(connection?.needs ?? {}).length;
  const id = newId(ID_PREFIX.gitAccount);
  const now = deps.clock.now();
  await deps.tx.run(async () => {
    // SQLite already serializes writers. PostgreSQL needs a lock even for a missing label.
    if (deps.store.driver === 'postgres') {
      await deps.store.get('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `git.account.${data.label}`,
      ]);
    }
    const existing = await findAccountRow(deps, data.label);
    if (existing) {
      throw conflict(`git account ${data.label} already exists`);
    }

    const secret = await deps.secretsService.create({
      kind: `git-${data.method}`,
      label: `git account ${data.label}`,
      value: /** @type {string} */ (data.secret),
    });
    await deps.store.run(
      `INSERT INTO git_accounts (id, label, host, host_type, api_url, method, username, secret_ref, app_id,
         client_id, public_key, is_default, expires_at, created_at, updated_at, connection)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        toFlag(isDefault),
        data.expiresAt,
        now,
        now,
        connection ? toJson(connection) : null,
      ]
    );
    if (isDefault) {
      await clearDefaults(deps, 'git_accounts', { id, host: data.host });
    }

    await changed(deps, 'account', id);
  });

  return getAccount(deps, id);
};

/**
 * Only a replacement sign-in may change a CLI credential or its destination.
 *
 * @param {GitAccountRecord} account - Current account
 * @param {import('zod').input<typeof accountUpdate>} data - Changes
 * @param {string} [expectedDir] - Sign-in generation
 * @returns {void}
 */
const checkCliUpdate = (account, data, expectedDir) => {
  if (
    account.method === 'cli' &&
    expectedDir === undefined &&
    (data.apiUrl !== undefined || data.secret !== undefined)
  ) {
    throw conflict('sign in again to change a CLI login or its API endpoint');
  }
};

/** @typedef {{state?:import('#src/githosts/types.d.ts').Connection, revision:number}} ConnectionUpdate */
/** @typedef {import('zod').output<typeof accountUpdate>} AccountPatch */

/**
 * Hold the account row lock while comparing the old sign-in generation.
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Account being written
 * @param {string} generation - Expected CLI login directory
 */
const checkCliGeneration = async (deps, account, generation) => {
  const current = await deps.secretsService.resolve(account.secretRef);
  if (
    !current ||
    account.method !== 'cli' ||
    JSON.parse(current)?.dir !== generation
  ) {
    throw conflict('the git login changed during sign-in');
  }
};

/**
 * Apply credential and cache changes inside the account update transaction.
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Locked account
 * @param {AccountPatch} data - Patch
 */
const accountSideEffects = async (deps, account, data) => {
  if (data.secret !== undefined && account.secretRef) {
    await deps.secretsService.update(refToId(account.secretRef), data.secret);
  }
  if (data.isDefault) {
    await clearDefaults(deps, 'git_accounts', account);
  }
  if (
    [data.secret, data.apiUrl, data.username, data.clientId].some(
      value => value !== undefined
    )
  ) {
    await forgetIntegration(deps, account.id);
  }
  await changed(deps, 'account', account.id);
};

/**
 * Replace a credential and its grant metadata in the same transaction.
 * @param {AccountDeps} deps - Services
 * @param {string} idOrLabel - Account identifier
 * @param {import('zod').input<typeof accountUpdate>} patch - Changes
 * @param {string|ConnectionUpdate} [expected] - CLI generation or managed connection revision
 * @returns {Promise<GitAccountRecord>} Updated account
 */
export const updateAccount = async (deps, idOrLabel, patch, expected) => {
  const data = parseInput(accountUpdate, patch, 'git account change');
  const account = await getAccount(deps, idOrLabel);
  const expectedDir = typeof expected === 'string' ? expected : undefined;
  const connection = typeof expected === 'object' ? expected : undefined;
  checkCliUpdate(account, data, expectedDir);
  const replacesCredentials = [
    data.apiUrl,
    data.secret,
    data.clientId,
    data.expiresAt,
  ].some(value => value !== undefined);
  if (account.connection && !connection && replacesCredentials) {
    throw conflict('Use Edit permissions to update this connection');
  }

  const columns = {
    label: data.label,
    api_url: data.apiUrl,
    username: data.username,
    client_id: data.clientId,
    expires_at: data.expiresAt,
    is_default:
      data.isDefault === undefined ? undefined : toFlag(data.isDefault),
    last_check: data.secret === undefined ? undefined : null,
    connection: connection?.state ? toJson(connection.state) : undefined,
    updated_at: deps.clock.now(),
  };
  const set = Object.entries(columns).filter(
    ([, value]) => value !== undefined
  );
  let where = replacesCredentials ? 'id = ? AND connection IS NULL' : 'id = ?';
  if (connection) {
    where = 'id = ? AND connection_revision = ?';
  }
  const params = [
    ...set.map(([, value]) => /** @type {SqlValue} */ (value)),
    account.id,
  ];
  if (connection) {
    params.push(connection.revision);
  }
  await deps.tx.run(async () => {
    const assignments = set.map(([key]) => `${key} = ?`).join(', ');
    const result = await deps.store.run(
      `UPDATE git_accounts SET ${assignments}, connection_revision = connection_revision + 1 WHERE ${where}`,
      params
    );
    if (!result.changes) {
      throw conflict('Git host connection changed. Refresh and retry');
    }
    if (expectedDir !== undefined) {
      if (account.id !== idOrLabel) {
        throw conflict('the git login changed during sign-in');
      }
      await checkCliGeneration(deps, account, expectedDir);
    }
    await accountSideEffects(deps, account, data);
  });

  return getAccount(deps, account.id);
};

/**
 * Stores the result of an account's test, and the expiry the host reported.
 *
 * @param {AccountDeps} deps - The store and clock
 * @param {string} id - The account
 * @param {{ check: GitCheck, expiresAt?: number | null }} result - The check
 * @returns {Promise<GitCheck>} The sanitized check
 */
export const recordAccountCheck = async (deps, id, { check, expiresAt }) => {
  const account = await getAccount(deps, id);
  const clean = await maskCheck(deps, account, check);
  clean.detail = scrubText(clean.detail);
  const stored = toJson({ ...clean, version: CHECK_VERSION });
  await deps.tx.run(async () => {
    await deps.store.run(
      expiresAt === undefined
        ? 'UPDATE git_accounts SET last_check = ? WHERE id = ?'
        : 'UPDATE git_accounts SET last_check = ?, expires_at = ? WHERE id = ?',
      expiresAt === undefined ? [stored, id] : [stored, expiresAt, id]
    );
    await changed(deps, 'account', id);
  });
  return clean;
};

/**
 * Removes an account and its secret. Refused while a mapping, a profile or
 * a GitHub runner pool uses it.
 *
 * @param {AccountDeps} deps - The store,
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

/**
 * Read OAuth expiry, revision and tokens from the same database snapshot.
 * @param {ServiceDeps} deps - Store and master key
 * @param {GitAccountRecord} expected - Destination chosen by the caller
 */
export const oauthSnapshot = async (deps, expected) => {
  const row = await deps.store.get(
    `SELECT a.*, s.id AS secret_id, s.nonce, s.ciphertext, s.tag
     FROM git_accounts a JOIN secrets s ON a.secret_ref = 'secret:' || s.id
     WHERE a.id = ? AND a.method = 'oauth'`,
    [expected.id]
  );
  const account = row && toAccount(row);
  if (
    !row ||
    !account ||
    account.host !== expected.host ||
    account.hostType !== expected.hostType ||
    account.apiUrl !== expected.apiUrl ||
    account.connection?.baseUrl !== expected.connection?.baseUrl ||
    account.secretRef !== expected.secretRef ||
    account.clientId !== expected.clientId
  ) {
    throw conflict('the git login changed, retry');
  }
  return {
    account,
    secret: decrypt(deps, { ...row, id: row.secret_id }).toString('utf8'),
  };
};

/**
 * Read the encrypted login and its destination in one statement. Reject a
 * stale caller before handing out a credential for a different endpoint.
 *
 * @param {ServiceDeps} deps - Store and master key
 * @param {GitAccountRecord} account - Intended destination
 * @returns {Promise<string>} The matching login
 */
export const cliSnapshot = async (deps, account) => {
  const row = await deps.store.get(
    `SELECT s.*, a.host, a.host_type, a.api_url, a.secret_ref
     FROM git_accounts a JOIN secrets s ON a.secret_ref = 'secret:' || s.id
     WHERE a.id = ? AND a.method = 'cli'`,
    [account.id]
  );
  if (
    !row ||
    row.host !== account.host ||
    row.host_type !== account.hostType ||
    row.api_url !== account.apiUrl ||
    row.secret_ref !== account.secretRef
  ) {
    throw conflict('the git login changed, retry');
  }
  return decrypt(deps, row).toString('utf8');
};

/**
 * Lock the account before comparing its encrypted login with the one read
 * before calling the CLI. A concurrent sign-in must win over an old refresh.
 *
 * @param {ServiceDeps & { secretsService: SecretsService }} deps - Store and secrets
 * @param {GitAccountRecord} account - The account being refreshed
 * @param {string} previous - Original login
 * @param {{next:string,expiresAt:number|null}} update - New login and deadline
 * @returns {Promise<void>}
 */
export const refreshCliSecret = async (
  deps,
  account,
  previous,
  { next, expiresAt }
) => {
  await deps.tx.run(async () => {
    const result = await deps.store.run(
      "UPDATE git_accounts SET expires_at = ? WHERE id = ? AND method = 'cli'",
      [expiresAt, account.id]
    );
    const current = await deps.secretsService.resolve(account.secretRef);
    if (!result.changes || !account.secretRef || current !== previous) {
      throw conflict('the git login changed during refresh, retry');
    }
    await deps.secretsService.update(refToId(account.secretRef), next);
  });
};
