import { hasErrorCode } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { redactUrl } from '#core/url.mjs';
import { knownSecrets } from '#git/known-secrets.mjs';

import { classifyFailure } from './account-failure.mjs';
import { storedCredential } from './git-credential.mjs';
import { toAccount } from './git-records.mjs';

/** @import { GitAccountRecord, GitCheck } from '#git/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { AccountDeps } from './git-accounts.mjs' */

/**
 * Keep the fixed status enum intact even for a short test credential.
 *
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Owner of the check
 * @param {GitCheck} check - Host result
 * @returns {Promise<GitCheck>} The masked check
 */
const maskCheck = async (deps, account, check) => {
  const secret = await storedCredential(deps, account);
  const { status, at, ...fields } = check;
  fields.detail = redactUrl(fields.detail);
  return {
    status,
    at,
    ...scrubRecord(fields, ...knownSecrets(account, secret)),
  };
};

/**
 * Whether an account's stored credential opens. A deleted one counts as open:
 * `storedCredential` reads both as none, and only the damaged one needs the
 * person.
 *
 * @param {AccountDeps} deps - The secrets
 * @param {GitAccountRecord} account - The account
 * @returns {Promise<boolean>} False when it is stored and cannot be read
 */
const opensCredential = async ({ secretsService }, { secretRef }) => {
  try {
    await secretsService.resolve(secretRef);

    return true;
  } catch (error) {
    return hasErrorCode(error, 'E_NOT_FOUND');
  }
};

/**
 * The check of a person's account. One whose credential no longer opens must
 * not keep the person from being read, told or removed. Whose it is stays
 * known, so that only the same user's token renews it.
 *
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Owner of the check
 * @param {GitCheck} check - Host result
 * @returns {Promise<GitCheck>} The masked check
 */
const personCheck = async (deps, account, check) => {
  const opens = await opensCredential(deps, account);

  if (opens) {
    return maskCheck(deps, account, check);
  }

  const remedy =
    account.method === 'token'
      ? 'Renew it, or remove the account and connect it again.'
      : 'Remove the account and connect it again.';

  return {
    status: 'fail',
    at: check.at,
    detail: `The stored credential cannot be opened. ${remedy}`,
    login: check.login,
    unreadable: true,
  };
};

/**
 * A check without what must not be shown or stored.
 *
 * @param {AccountDeps} deps - Services
 * @param {GitAccountRecord} account - Owner of the check
 * @param {GitCheck} check - Host result
 * @returns {Promise<GitCheck>} The masked check
 */
export const cleanCheck = (deps, account, check) =>
  account.personId
    ? personCheck(deps, account, check)
    : maskCheck(deps, account, check);

/**
 * @param {AccountDeps} deps - Services
 * @param {Row} row - Stored account
 * @returns {Promise<GitAccountRecord>} The account with its check masked
 */
export const readAccount = async (deps, row) => {
  const account = toAccount(row);
  if (account.lastCheck) {
    account.lastCheck = await cleanCheck(deps, account, account.lastCheck);
    if (account.lastCheck.status === 'fail') {
      account.lastErrorClass = classifyFailure(account.lastCheck.detail);
    }
  }
  return account;
};
