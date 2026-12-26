import { TERMS } from '#web/lib/terms.mjs';

import { createKvService } from './kv.mjs';
import {
  localRuntime,
  readyForUse,
  receiptVersions,
  standaloneReviewVersion,
} from './terms.mjs';

/** @import { Account, AccountsDeps, ServiceDeps } from './types.d.ts' */

/** Check the CLI's own login only when there is a standalone review to renew.
 * @param {ServiceDeps} deps - Local store
 * @param {string} kind - Selected provider
 * @param {boolean} recordUse - Record an actual attempt
 * @returns {Promise<boolean>} False while the owner still has terms to review.
 */
const standaloneReady = async (deps, kind, recordUse) => {
  const versions = await receiptVersions(deps.store);
  const version = standaloneReviewVersion(versions, kind);
  const kv = createKvService(deps);
  if (localRuntime(kind) && versions.has(`${kind}:${kind}`)) {
    return readyForUse(kv, kind, kind, recordUse);
  }
  if (!version) {
    const pending = await kv.get('integration.review', `${kind}:install`);
    if (!pending) {
      return true;
    }
  }
  if (version === TERMS[kind]?.version) {
    return true;
  }
  return readyForUse(kv, kind, 'install', recordUse);
};

/** @param {AccountsDeps} deps - Store
 * @param {string} provider - Provider
 * @param {Account|undefined} account - Selected login
 * @param {boolean} [recordUse] - Record an actual attempt
 * @returns {Promise<boolean>} Whether the selected login, or the CLI's own, may
 * run.
 */
export const loginReviewed = (deps, provider, account, recordUse = true) =>
  account
    ? readyForUse(createKvService(deps), provider, account.id, recordUse)
    : standaloneReady(deps, provider, recordUse);

/** Keep an unreviewed account from blocking another usable login.
 * @param {ServiceDeps} deps - Target store
 * @param {Account[]} ranked - Eligible logins, in preference order
 * @returns {Promise<Account[]>} The logins with a current receipt, or all of
 * them when none has one.
 */
export const preferReviewed = async (deps, ranked) => {
  if (ranked.length < 2) {
    return ranked;
  }
  const versions = await receiptVersions(deps.store);
  const current = ranked.filter(
    ({ provider, id }) =>
      versions.get(`${provider}:${id}`) === TERMS[provider]?.version
  );
  return current.length ? current : ranked;
};

/** Check before leasing so review never consumes an attempt.
 * @param {AccountsDeps} deps - Store
 * @param {string} provider - Provider
 * @param {{pinned:string|null, recordUse:boolean}} options - Job pin and whether this is an attempt
 * @param {(deps:AccountsDeps,provider:string,options:{})=>Promise<Account|undefined>} select - Automatic selection
 * @returns {Promise<boolean>} False only when an existing login is waiting for
 * a terms review.
 */
export const accountReady = async (
  deps,
  provider,
  { pinned, recordUse },
  select
) => {
  if (pinned) {
    const row = await deps.store.get(
      'SELECT provider, enabled FROM accounts WHERE id = ?',
      [pinned]
    );
    if (!row || row.provider !== provider || !Number(row.enabled)) {
      return true;
    }
    return readyForUse(createKvService(deps), provider, pinned, recordUse);
  }
  const account = await select(deps, provider, {});
  return loginReviewed(deps, provider, account, recordUse);
};
