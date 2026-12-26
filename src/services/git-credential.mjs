import { conflict, invalid, isVespiaryError } from '#core/errors.mjs';

import { secretLabel, toAccount } from './git-records.mjs';
import { decrypt } from './secrets.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { SecretsService, ServiceDeps } from './types.d.ts' */

/** @typedef {ServiceDeps & { secretsService: SecretsService }} CredentialDeps */

/**
 * The error for an account whose secret was deleted, with the way that gives
 * this kind of account a credential again.
 *
 * @param {GitAccountRecord} account - The account
 * @returns {VespiaryError} The error to throw
 */
const missingCredential = ({ label, method, connection }) => {
  let how = `enter it again (API: secret, CLI: vespiary git accounts set ${label} --secret -)`;

  if (connection) {
    how = 'use Edit permissions to enter it again';
  } else if (method === 'oauth') {
    how = `sign in again (CLI: vespiary integrations login git:${label})`;
  } else if (method === 'cli') {
    how =
      'sign in to another account (CLI: vespiary git accounts add <label> --cli-login)';
  }

  return invalid(`git account ${label}: its credential is missing, ${how}`);
};

/**
 * An account's stored credential, or null once its secret was deleted or no
 * longer decrypts: neither may keep the accounts from being listed, or one
 * from being removed or given another credential.
 *
 * @param {CredentialDeps} deps - The secrets
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<string | null>} The plaintext, or null
 */
export const storedCredential = async ({ secretsService }, { secretRef }) => {
  try {
    const value = await secretsService.resolve(secretRef);

    return value;
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }

    return null;
  }
};

/**
 * The ref an account holds now. A record read before its row was locked can
 * name a secret that was left to another user since.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The account
 * @returns {Promise<string | null>} The ref, or null
 */
export const currentRef = async ({ store }, id) => {
  const row = await store.get(
    'SELECT secret_ref FROM git_accounts WHERE id = ?',
    [id]
  );

  return row?.secret_ref ?? null;
};

/**
 * Replaces an account's credential. Runs inside the account's update.
 *
 * @param {CredentialDeps} deps - The store and secrets
 * @param {GitAccountRecord} account - The account
 * @param {string} value - The new credential
 * @returns {Promise<void>}
 */
export const replaceCredential = async (deps, account, value) => {
  const { id, method } = account;
  const held = await currentRef(deps, id);
  const ref = await deps.secretsService.replace(held, {
    user: { table: 'git_accounts', id },
    kind: `git-${method}`,
    label: secretLabel(account),
    value,
  });

  await deps.store.run('UPDATE git_accounts SET secret_ref = ? WHERE id = ?', [
    ref,
    id,
  ]);
};

/**
 * Read OAuth expiry, revision and tokens from the same database snapshot.
 * @param {ServiceDeps} deps - Store and master key
 * @param {GitAccountRecord} expected - Destination chosen by the caller
 * @returns {Promise<{ account: GitAccountRecord, secret: string }>} The account
 * and its decrypted secret
 */
export const oauthSnapshot = async (deps, expected) => {
  const row = await deps.store.get(
    `SELECT a.*, s.id AS secret_id, s.nonce, s.ciphertext, s.tag
     FROM git_accounts a LEFT JOIN secrets s ON a.secret_ref = 'secret:' || s.id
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
  if (!row.secret_id) {
    throw missingCredential(account);
  }
  return {
    account,
    secret: decrypt(deps, { ...row, id: row.secret_id }).toString('utf8'),
  };
};

/**
 * Read the encrypted credential and its destination in one statement. Reject a
 * stale caller before handing out a credential for a different endpoint.
 *
 * @param {ServiceDeps} deps - Store and master key
 * @param {GitAccountRecord} account - Intended destination
 * @returns {Promise<string>} The matching credential
 */
export const secretSnapshot = async (deps, account) => {
  const row = await deps.store.get(
    `SELECT s.*, a.host, a.host_type, a.api_url, a.secret_ref
     FROM git_accounts a LEFT JOIN secrets s ON a.secret_ref = 'secret:' || s.id
     WHERE a.id = ?`,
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
  if (!row.id) {
    throw missingCredential(account);
  }
  return decrypt(deps, row).toString('utf8');
};
