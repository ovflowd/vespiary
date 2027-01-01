import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { scrubText } from '#core/scrub.mjs';
import { parseInput } from '#core/validation.mjs';
import { apiBase } from '#git/hosts.mjs';
import { fromJson, toFlag, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { cleanCheck, readAccount } from './git-account-check.mjs';
import {
  assertMayConnect,
  assertNoDefault,
  refuseTakenLabel,
} from './git-account-rules.mjs';
import { currentRef, replaceCredential } from './git-credential.mjs';
import { accountChanged } from './git-links.mjs';
import {
  accountCreate,
  accountUpdate,
  changed,
  findAccountRow,
  clearDefaults,
  lockDefaults,
  CHECK_VERSION,
  findAccountById,
  OWNED,
  ownerOf,
  secretLabel,
  SHARED,
  storedName,
} from './git-records.mjs';
import { forgetIntegration } from './integration-cache.mjs';
import { refToId } from './secrets.mjs';

/** @import { Connection } from '#src/githosts/types.d.ts' */
/** @import { input, output } from 'zod' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   GitAccountRecord,
 *   GitCheck,
 *   GitMapping,
 *   GitProfileRecord,
 * } from '#git/types.d.ts'
 */
/** @import { GitScope } from './git-records.mjs' */
/** @import { SecretsService, ServiceDeps } from './types.d.ts' */

/** @typedef {GitScope & { secretsService: SecretsService }} AccountDeps */

/**
 * Lists Vespiary's accounts, or a person's, by label.
 *
 * @param {AccountDeps} deps - The store, and whose accounts
 * @returns {Promise<GitAccountRecord[]>} The accounts
 */
export const listAccounts = async deps => {
  const rows = await deps.store.all(
    `SELECT * FROM git_accounts WHERE ${OWNED} AND COALESCE(project_id, '') = ? ORDER BY label`,
    [ownerOf(deps), deps.projectId ?? '']
  );

  return Promise.all(rows.map(row => readAccount(deps, row)));
};

/**
 * Reads an account by id or label.
 *
 * @param {AccountDeps} deps - The store
 * @param {string} idOrLabel - Its id or label
 * @param {{idOnly?:boolean, projectId?:string}} [options] - Require an account
 * ID, and the project whose own accounts count too
 * @returns {Promise<GitAccountRecord>} The account
 */
export const getAccount = async (deps, idOrLabel, options) => {
  const scope = { ...deps, projectId: options?.projectId ?? deps.projectId };
  const find = options?.idOnly ? findAccountById : findAccountRow;
  const row = await find(scope, idOrLabel);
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
  // 0.3 lists people's accounts too, and can mark one as the default.
  const row = await deps.store.get(
    `SELECT * FROM git_accounts WHERE host = ? AND is_default = 1 AND ${SHARED}`,
    [host, ownerOf(deps)]
  );

  return row ? readAccount(deps, row) : null;
};

/**
 * Adds an account; its secret goes to the secrets table.
 *
 * @param {AccountDeps} deps - The store,
 * transactor, clock and secrets
 * @param {input<typeof accountCreate>} input - The account
 * @param {Connection} [connection] - Verified grant state
 * @returns {Promise<GitAccountRecord>} The account
 */
export const createAccount = async (deps, input, connection) => {
  const data = parseInput(accountCreate, input, 'git account');
  assertNoDefault(deps, data);
  const label = storedName(deps, data.label);
  const isDefault =
    data.isDefault && !Object.keys(connection?.needs ?? {}).length;
  const id = newId(ID_PREFIX.gitAccount);
  const now = deps.clock.now();
  await deps.tx.run(async () => {
    await lockDefaults(deps, 'git_accounts', isDefault);

    if (deps.personId) {
      await assertMayConnect(deps, deps.personId);
    }
    // SQLite already serializes writers. PostgreSQL needs a lock even for a missing label.
    if (deps.store.driver === 'postgres') {
      await deps.store.get('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `git.account.${label}`,
      ]);
    }
    await refuseTakenLabel(deps, data.label);

    const secret = await deps.secretsService.create(
      {
        kind: `git-${data.method}`,
        label: secretLabel({ label, personId: deps.personId }),
        value: /** @type {string} */ (data.secret),
      },
      'owned'
    );
    await deps.store.run(
      `INSERT INTO git_accounts (id, label, host, host_type, api_url, method, username, secret_ref, app_id,
         client_id, public_key, is_default, expires_at, created_at, updated_at, connection, person_id, project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        label,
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
        deps.personId ?? null,
        deps.projectId ?? null,
      ]
    );
    if (isDefault) {
      await clearDefaults(deps, 'git_accounts', { id, host: data.host });
    }

    await accountChanged(deps, id);
  });

  return getAccount(deps, id);
};

/**
 * Only a replacement sign-in may change a CLI credential or its destination.
 *
 * @param {GitAccountRecord} account - Current account
 * @param {input<typeof accountUpdate>} data - Changes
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

/** @typedef {{state?:Connection, revision:number}} ConnectionUpdate */
/** @typedef {output<typeof accountUpdate>} AccountPatch */

/**
 * Whether a patch sends the credential to another API. The default URL written
 * out, or a trailing slash, is still the same one.
 *
 * @param {GitAccountRecord} account - Current account
 * @param {AccountPatch} data - Changes
 * @returns {boolean} True for a new API URL
 */
const movesApi = (account, { apiUrl }) =>
  apiUrl !== undefined && apiBase({ ...account, apiUrl }) !== apiBase(account);

/**
 * Leaves a managed connection's credential to Edit permissions, and keeps any
 * other away from an API URL it was not entered for. An SSH key is exempt: it
 * only goes to the account's host, which never changes, and nobody could enter
 * a generated one again.
 *
 * @param {GitAccountRecord} account - Current account
 * @param {AccountPatch} data - Changes
 * @returns {void}
 */
const checkReplacement = (account, data) => {
  if (account.connection) {
    throw conflict('Use Edit permissions to update this connection');
  }
  if (
    movesApi(account, data) &&
    data.secret === undefined &&
    account.method !== 'ssh'
  ) {
    throw invalid(
      account.method === 'oauth'
        ? `git account ${account.label}: its sign-in stays with its API URL, sign in to another account for the new one (CLI: vespiary git accounts login)`
        : `git account ${account.label}: enter its token or key again to use it with a new API URL, or add another account for that URL`
    );
  }
};

/**
 * Whether the last test says nothing about the account any more. A managed
 * connection keeps its failed test under a new username, since it counts as
 * working without one.
 *
 * @param {GitAccountRecord} account - Current account
 * @param {AccountPatch} data - Changes
 * @returns {boolean} True for a new credential, API URL or username
 */
const outdatesCheck = (account, data) =>
  data.secret !== undefined ||
  movesApi(account, data) ||
  (!account.connection &&
    data.username !== undefined &&
    data.username !== account.username);

/**
 * Hold the account row lock while comparing the old sign-in generation.
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Account being written
 * @param {string} generation - Expected CLI login directory
 */
const checkCliGeneration = async (deps, account, generation) => {
  const ref = await currentRef(deps, account.id);
  const current = await deps.secretsService.resolve(ref);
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
    await replaceCredential(deps, account, data.secret);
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
  await accountChanged(deps, account.id);
};

/**
 * The columns a patch writes, with their values.
 *
 * @param {AccountDeps} deps - The clock, and whose account
 * @param {GitAccountRecord} account - Current account
 * @param {AccountPatch} data - Changes
 * @param {ConnectionUpdate} [connection] - Verified grant state
 * @returns {[string, SqlValue][]} Each column once
 */
const columnsOf = (deps, account, data, connection) => {
  const columns = {
    label: data.label === undefined ? undefined : storedName(deps, data.label),
    api_url: data.apiUrl,
    username: data.username,
    client_id: data.clientId,
    // A new credential does not expire when the old one did.
    expires_at: data.secret ? (data.expiresAt ?? null) : data.expiresAt,
    is_default:
      data.isDefault === undefined ? undefined : toFlag(data.isDefault),
    last_check: outdatesCheck(account, data) ? null : undefined,
    connection: connection?.state ? toJson(connection.state) : undefined,
    updated_at: deps.clock.now(),
  };

  return /** @type {[string, SqlValue][]} */ (
    Object.entries(columns).filter(([, value]) => value !== undefined)
  );
};

/**
 * Replace a credential and its grant metadata in the same transaction.
 * @param {AccountDeps} deps - Services
 * @param {string} idOrLabel - Account identifier
 * @param {input<typeof accountUpdate>} patch - Changes
 * @param {string|ConnectionUpdate} [expected] - CLI generation or managed connection revision
 * @returns {Promise<GitAccountRecord>} Updated account
 */
export const updateAccount = async (deps, idOrLabel, patch, expected) => {
  const data = parseInput(accountUpdate, patch, 'git account change');
  assertNoDefault(deps, data);
  const account = await getAccount(deps, idOrLabel);
  const expectedDir = typeof expected === 'string' ? expected : undefined;
  const connection = typeof expected === 'object' ? expected : undefined;
  checkCliUpdate(account, data, expectedDir);
  const { apiUrl, secret, clientId, expiresAt } = data;
  const replacesCredentials = [apiUrl, secret, clientId, expiresAt].some(
    value => value !== undefined
  );
  if (!connection && replacesCredentials) {
    checkReplacement(account, data);
  }

  const set = columnsOf(deps, account, data, connection);
  // The checks above hold only for the address this read.
  let where = "id = ? AND COALESCE(api_url, '') = ?";
  const params = [
    ...set.map(([, value]) => value),
    account.id,
    account.apiUrl ?? '',
  ];
  if (connection) {
    where += ' AND connection_revision = ?';
    params.push(connection.revision);
  } else if (replacesCredentials) {
    where += ' AND connection IS NULL';
  }
  await deps.tx.run(async () => {
    await lockDefaults(deps, 'git_accounts', data.isDefault);
    await refuseTakenLabel(deps, data.label, account.label);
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
 * Stores the result of an account's test, and the expiry and the confirmed
 * addresses the host reported. The result is dropped when the account changed
 * its API URL, username or credential during the test, as it is about the old
 * ones: the conditions of the UPDATE tell. An OAuth sign-in may renew its token
 * for the very test, so there a new one does not count.
 *
 * @param {AccountDeps} deps - The store and clock
 * @param {string} id - The account
 * @param {{ check: GitCheck, expiresAt?: number | null, emails?: string[], tested?: Pick<GitAccountRecord, 'apiUrl' | 'username' | 'connectionRevision' | 'projectId'> }} result
 * - The check, and the account as it was tested
 * @returns {Promise<GitCheck>} The sanitized check
 */
export const recordAccountCheck = async (
  deps,
  id,
  { check, expiresAt, emails, tested }
) => {
  const account = await getAccount(deps, id, { projectId: tested?.projectId });
  const clean = await cleanCheck(deps, account, check);

  if (clean.unreadable) {
    // Not stored: with the right master key the account works again.
    return clean;
  }

  clean.detail = scrubText(clean.detail);
  const stored = toJson({ ...clean, version: CHECK_VERSION });
  const { apiUrl, username, connectionRevision = 0 } = tested ?? account;
  const columns = Object.entries({
    last_check: stored,
    expires_at: expiresAt,
    emails: emails && toJson(emails),
  }).filter(([, value]) => value !== undefined);
  const assignments = columns.map(([column]) => `${column} = ?`).join(', ');
  await deps.tx.run(async () => {
    const { changes } = await deps.store.run(
      `UPDATE git_accounts SET ${assignments}
       WHERE id = ? AND COALESCE(api_url, '') = ? AND COALESCE(username, '') = ?
         AND (method = 'oauth' OR connection_revision = ?)`,
      [
        ...columns.map(([, value]) => /** @type {SqlValue} */ (value)),
        id,
        apiUrl ?? '',
        username ?? '',
        connectionRevision,
      ]
    );
    if (changes) {
      await changed(deps, 'account', id);
    }
  });
  return clean;
};

/**
 * Refuses to remove an account that a mapping, a profile or a GitHub runner
 * pool uses.
 *
 * @param {AccountDeps} deps - The store
 * @param {GitAccountRecord} account - The account, locked by the caller
 * @returns {Promise<void>}
 */
const assertUnused = async (deps, account) => {
  const used = await deps.store.get(
    `SELECT (SELECT COUNT(*) FROM git_mappings WHERE account_id = ? OR projects_account_id = ?) AS mappings,
       (SELECT COUNT(*) FROM git_profiles WHERE account_id = ?) AS profiles`,
    [account.id, account.id, account.id]
  );
  if (Number(used?.mappings) > 0 || Number(used?.profiles) > 0) {
    throw conflict(
      `git account ${account.label} is used by ${used?.mappings} mappings and ${used?.profiles} profiles`
    );
  }

  const github = await deps.store.all(
    "SELECT name, options FROM runner_pools WHERE kind = 'github'"
  );
  const pools = github.filter(
    pool => fromJson(pool.options, {}).account === account.id
  );
  if (pools.length > 0 && !account.personId) {
    throw conflict(
      `git account ${account.label} is used by runner pool(s) ${pools.map(row => row.name).join(', ')}`
    );
  }
};

/**
 * Removes an account, and its secret if nothing else uses it. Refused while a
 * mapping, a profile or a GitHub runner pool uses the account. Those cannot use
 * a person's, so they do not keep it.
 *
 * @param {AccountDeps} deps - The store,
 * transactor and secrets
 * @param {string} idOrLabel - The account
 * @param {{idOnly?:boolean}} [options] - Require an account ID
 * @returns {Promise<void>}
 */
export const removeAccount = async (deps, idOrLabel, options) => {
  const account = await getAccount(deps, idOrLabel, options);

  await deps.tx.run(async () => {
    // Row FOR UPDATE: what takes the account meanwhile is counted, or finds it
    // gone.
    await deps.store.get(
      `SELECT id FROM git_accounts WHERE id = ?${forUpdate(deps.store)}`,
      [account.id]
    );

    if (account.personId) {
      // 0.3 lists people's accounts too, and lets owners choose one.
      for (const table of ['git_mappings', 'git_profiles']) {
        await deps.store.run(
          `UPDATE ${table} SET account_id = NULL WHERE account_id = ?`,
          [account.id]
        );
      }
    }

    await assertUnused(deps, account);

    // Another server may have changed the credential since the row was read.
    const removed = await deps.store.get(
      'DELETE FROM git_accounts WHERE id = ? RETURNING secret_ref',
      [account.id]
    );
    if (removed?.secret_ref) {
      await deps.secretsService.release(refToId(String(removed.secret_ref)), {
        table: 'git_accounts',
        id: account.id,
      });
    }
    await forgetIntegration(deps, account.id);
    await accountChanged(deps, account.id);
  });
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
    const ref = await currentRef(deps, account.id);
    const current = await deps.secretsService.resolve(ref);
    if (!result.changes || !ref || current !== previous) {
      throw conflict('the git login changed during refresh, retry');
    }
    await replaceCredential(deps, account, next);
  });
};
