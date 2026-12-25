import { conflict, invalid, unavailable } from '#core/errors.mjs';

import { toAccount, verify } from './account-health.mjs';
import { getRow } from './account-read.mjs';
import * as terms from './account-terms.mjs';
import { announceUsable } from './account-usable.mjs';
import {
  CREDENTIAL_RESET,
  isSecretRef,
  refToId,
  secretRef,
} from './secrets.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { AccountsDeps, SecretsService } from './types.d.ts' */

/**
 * Stores a plaintext credential (or checks an existing ref).
 *
 * @param {SecretsService} secrets - The secrets service
 * @param {string} value - The plaintext or a `secret:<id>` ref
 * @param {{ authKind: string, name: string }} owner - The account's auth
 * kind and `provider/label`
 * @returns {Promise<string>} The secret id
 */
export const storeCredential = async (secrets, value, { authKind, name }) => {
  const ref = await secrets.toRef(value, {
    kind: `account.${authKind}`,
    label: name,
  });

  return refToId(ref);
};

/**
 * The SET clauses for an account's new credential. A replaced secret keeps
 * its id unless something else uses it; a new one is stored; dropping one is
 * only allowed for `cli_login`.
 * Any change clears the account's last error, and a new one makes it usable.
 *
 * @param {AccountsDeps} deps - The secrets service and the listeners
 * @param {Row} row - The account's row
 * @param {string | null} value - The new credential, a `secret:<id>` ref, or
 * null to drop it
 * @returns {Promise<{ sets: string[], params: SqlValue[] }>} The clauses and
 * their parameters
 */
export const credentialChange = async (deps, row, value) => {
  const { secretsService } = deps;
  /** @type {string[]} */
  const sets = [];
  /** @type {SqlValue[]} */
  const params = [];

  if (value === null) {
    if (row.auth_kind !== 'cli_login') {
      throw invalid('only cli_login accounts can drop their secret');
    }

    sets.push('secret_id = NULL');
  } else {
    const made = {
      kind: `account.${row.auth_kind}`,
      label: `${row.provider}/${row.label}`,
    };
    const ref = await (row.secret_id && !isSecretRef(value)
      ? secretsService.replace(secretRef(row.secret_id), {
          ...made,
          user: { table: 'accounts', id: row.id },
          value,
        })
      : secretsService.toRef(value, made));

    sets.push('secret_id = ?');
    params.push(refToId(ref));
    announceUsable(deps, row.id);
  }

  sets.push(CREDENTIAL_RESET);

  return { sets, params };
};

/**
 * In-process only (executor): the account's credential.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {string} id - The account id
 * @returns {Promise<string | null>} The plaintext, or null for `cli_login`
 * accounts
 */
export const credential = async (deps, id) => {
  const row = await getRow(deps, id);

  return row.secret_id ? deps.secretsService.reveal(row.secret_id) : null;
};

/**
 * Verifies an account with its provider's tester, and records the outcome as
 * its last error.
 *
 * @param {AccountsDeps} deps - The store, clock, secrets service and testers
 * @param {string} id - The account id
 * @param {string} [stage] - Private home for a pending CLI login
 * @returns {Promise<{ ok: boolean, detail?: string }>} The test's outcome
 */
export const test = async (deps, id, stage) => {
  const row = await getRow(deps, id);
  const account = await toAccount(deps, row);
  const allowed = await terms.loginReviewed(deps, account.provider, account);
  if (!allowed) {
    throw conflict('Review the account terms in the dashboard');
  }
  const tester = deps.testers.get(account.provider);

  if (!tester) {
    throw unavailable(
      `no account tester registered for provider ${account.provider}`
    );
  }

  const secretValue = await credential(deps, id);
  const result = await verify(deps, account, tester, {
    value: secretValue,
    revision: row.credential_revision,
    stage,
  });
  // A pending login is not in the account's home yet.
  if (result.ok && !stage) {
    announceUsable(deps, id);
  }
  return result;
};
