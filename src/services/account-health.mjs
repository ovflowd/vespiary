import { hash } from 'node:crypto';

import { unavailable } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { redactUrl } from '#core/url.mjs';
import { boundReset } from '#providers/limits.mjs';
import { fromFlag, fromJson, num } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { classifyFailure } from './account-failure.mjs';
import { ACCOUNT_ERROR_MAX } from './constants.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Account, AccountFailure, AccountsDeps, AccountTester, AccountTestResult } from './types.d.ts' */

/**
 * Old fetch diagnostics can quote a truncated credential.
 * @param {string} text - Provider diagnostic
 * @param {string|null} secret - Known credential
 * @returns {string} Safe account detail
 */
const accountDetail = (text, secret) =>
  /Headers\.(?:append|set)|invalid header value|could not reach [^:]+:/i.test(
    text
  )
    ? 'Credential check failed'
    : scrubText(redactUrl(text), ACCOUNT_ERROR_MAX, secret);

/**
 * Maps `accounts` rows; the secret shows only whether it is set and its
 * fingerprint.
 *
 * @param {AccountsDeps} deps - The secrets service
 * @param {Row[]} rows - The rows
 * @returns {Promise<Account[]>} The accounts, in the same order
 */
export const toAccounts = async (deps, rows) => {
  const values = await deps.secretsService.revealAll(
    rows.flatMap(row => row.secret_id ?? [])
  );

  // A dangling secret id reads as no secret.
  return rows.map(row => toAccount(deps, row, values.get(row.secret_id)));
};

/**
 * Maps an `accounts` row.
 *
 * @param {AccountsDeps} deps - The master key and clock
 * @param {Row} row - The row
 * @param {string} [value] - Its credential
 * @returns {Account} The account
 */
const toAccount = ({ secrets, clock }, row, value) => {
  /** @type {Account['secret']} */
  const secretState =
    value === undefined
      ? { set: false }
      : { set: true, fingerprint: secrets.fingerprint(value) };

  // A usage limit says nothing about the account once it has reset.
  const reset =
    (row.last_error_class ?? classifyFailure(row.last_error ?? '')) ===
      'limit' &&
    row.cooldown_until !== null &&
    Number(row.cooldown_until) > Number(row.last_error_at) &&
    Number(row.cooldown_until) <= clock.now();
  let lastError = null;
  if (row.last_error && !reset) {
    // Without the credential we cannot safely display a legacy error.
    lastError =
      row.secret_id && !secretState.set
        ? 'Credential check failed'
        : accountDetail(row.last_error, value ?? null);
  }

  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    authKind: row.auth_kind,
    secret: secretState,
    enabled: fromFlag(row.enabled),
    weight: Number(row.weight),
    limits: fromJson(row.limits, {}),
    createdAt: Number(row.created_at),
    lastUsedAt: num(row.last_used_at),
    lastVerifiedAt: num(row.last_verified_at),
    lastError,
    lastErrorClass: lastError
      ? (row.last_error_class ?? classifyFailure(lastError))
      : null,
    lastErrorAt: reset ? null : num(row.last_error_at),
    cooldownUntil: num(row.cooldown_until),
  };
};

/**
 * Lock the account until its health update commits. Secret replacements
 * can reuse both the secret id and the value.
 * @param {AccountsDeps} deps - Services
 * @param {string} id - Account id
 * @returns {Promise<{value:string|null, revision:number}|undefined>} Locked credential state
 */
const lockedCredential = async ({ store, secretsService }, id) => {
  const row = await store.get(
    `SELECT secret_id, credential_revision FROM accounts WHERE id = ?${forUpdate(store)}`,
    [id]
  );
  if (!row) {
    return undefined;
  }
  let value = null;
  if (row.secret_id) {
    value = await secretsService.reveal(row.secret_id);
  }
  return { value, revision: row.credential_revision };
};

/**
 * Record an error, optionally with a usage reset. An error of a credential that
 * was replaced since says nothing about the new one: the locked row tells.
 * @param {AccountsDeps} deps - Services
 * @param {string} id - Account id
 * @param {string|null} error - Message or null to clear
 * @param {{until?:number,failure?:AccountFailure,held?:string|null}} [known] - Usage reset, what kind of error it is if the message alone does not tell, and the fingerprint of the credential the run held, null for none
 * @returns {Promise<void>}
 */
const recordError = (
  deps,
  id,
  error,
  { until, held, failure = classifyFailure(error ?? '') } = {}
) =>
  deps.tx.run(async () => {
    const secret = await lockedCredential(deps, id);
    if (
      secret === undefined ||
      (held !== undefined &&
        held !== (secret.value && deps.secrets.fingerprint(secret.value)))
    ) {
      return;
    }
    const detail = error === null ? null : accountDetail(error, secret.value);
    await deps.store.run(
      `UPDATE accounts SET last_error = ?, last_error_at = ?, last_error_class = ?,
       cooldown_until = COALESCE(?, cooldown_until) WHERE id = ?`,
      [
        detail,
        error === null ? null : deps.clock.now(),
        error === null ? null : failure,
        until ?? null,
        id,
      ]
    );
    await deps.tx.changed('account');
  });

/**
 * @param {AccountsDeps} deps - Services
 * @param {string} id - Account id
 * @param {string|null} error - Message or null to clear
 * @param {{failure?:AccountFailure,held?:string|null}} [known] - What kind of error it is, unless the message tells, and the fingerprint of the credential that failed
 * @returns {Promise<void>}
 */
export const setError = (deps, id, error, { failure, held } = {}) =>
  recordError(deps, id, error, { failure, held });

/**
 * @param {AccountsDeps} deps - Services
 * @param {string} id - Account id
 * @param {{until:number,error:string,held?:string|null}} cooldown - Usage reset, reason and the fingerprint of the credential that hit it
 * @returns {Promise<void>}
 */
export const setCooldown = (deps, id, { until, error, held }) =>
  recordError(deps, id, error, {
    held,
    until: boundReset(until, deps.clock.now()) ?? undefined,
    failure: 'limit',
  });

/**
 * @param {string|null} value - Credential or CLI login
 * @returns {string|null} Full digest, independent of the short display fingerprint
 */
const digest = value => (value === null ? null : hash('sha256', value));

/**
 * Record verification separately from job usage and provider cooldowns.
 * @param {AccountsDeps} deps - Store and clock
 * @param {Account} account - Account being checked
 * @param {{value:string|null, revision:number, stage?:string}} credential - Credential before the check
 * @returns {Promise<{ok:boolean,detail?:string}>} Safe response
 */
export const verify = async (
  deps,
  account,
  { value: secretValue, revision: testedRevision, stage }
) => {
  const { id, provider } = account;
  const tester = deps.testers.get(provider);

  if (!tester) {
    throw unavailable(`no account tester registered for provider ${provider}`);
  }

  const tested = digest(secretValue);
  /** @type {AccountTestResult} */
  let result;
  try {
    result = await tester(account, secretValue, stage);
  } catch (error) {
    result = {
      ok: false,
      detail: 'Credential check failed',
      code: /** @type {NodeJS.ErrnoException|null} */ (error)?.code,
    };
  }
  const { ok, detail } = result;
  const safe = detail && accountDetail(detail, secretValue);
  await deps.tx.run(async () => {
    const current = await lockedCredential(deps, id);
    if (
      current?.revision !== testedRevision ||
      digest(current.value) !== tested
    ) {
      return;
    }
    if (ok) {
      await deps.store.run(
        'UPDATE accounts SET last_verified_at = ?, last_error = NULL, last_error_at = NULL, last_error_class = NULL WHERE id = ?',
        [deps.clock.now(), id]
      );
    } else {
      await deps.store.run(
        'UPDATE accounts SET last_error = ?, last_error_at = ?, last_error_class = ? WHERE id = ?',
        [
          safe || 'test failed',
          deps.clock.now(),
          classifyFailure(detail ?? '', result),
          id,
        ]
      );
    }
    await deps.tx.changed('account');
  });
  return safe ? { ok, detail: safe } : { ok };
};

/**
 * Checks a CLI login before its account is stored. There is no row yet, so
 * nothing is recorded.
 *
 * @param {AccountsDeps} deps - The testers
 * @param {Account} account - The account to be
 * @param {string} [stage] - Private home for a pending login
 * @returns {Promise<{ok:boolean,detail?:string}>} Safe response
 */
export const testUnsaved = (deps, account, stage) =>
  verify(deps, account, { value: null, revision: 0, stage });
