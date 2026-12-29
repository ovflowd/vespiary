import { conflict, VespiaryError, isVespiaryError } from '#core/errors.mjs';
import { missingLockEntry } from '#core/lockfile.mjs';
import { sortingText } from '#executor/git-said.mjs';

/** @import {Entry} from './types.d.ts' */
/** @import { Lost } from './unjudged.mjs' */

/** What Git and the signers print when a key is missing or another one. */
const signing =
  /signer holds another key|gpg failed to sign|failed to sign the data|no private key found|no signing key/i;

/** The daemon asks these before it knows anything about the change. */
const asking = /^git (?:init|fetch|clone) failed: /;

/** What a node without a working GitHub login says. */
export const login = /gh could not refresh the login on ([^,\n]+)/i;

// Older workers put the cause after the branch. New workers report it first.
// A protection check reports HTTP 403 only for a temporary limit, and 401
// still requires a person to restore the login.
const protectionPause =
  /(?:HTTP (?:403|408)|the Git host limits requests): cannot verify branch protection for /i;

const network =
  /git transport failed: (?:network error|certificate not trusted)|cannot verify branch protection for \S+: (?!HTTP 401)|did not answer|HTTP (?:429|5\d\d)|git fetch failed:.*?(?:failed to connect|hung up|timed out|returned error: 5\d\d)|ECONNRESET|ETIMEDOUT|temporarily unavailable|could not resolve host|connection timed out|connection reset|landing lease lost|base moved during reconciliation|integration checkout mismatch/is;

/** @param {string} text - Failure
 * @returns {boolean} Whether a login or a host may answer later */
export const passing = text =>
  login.test(text) || protectionPause.test(text) || network.test(text);

/** @param {string} text - Failure
 * @returns {boolean} Whether a commit could not be signed */
export const signerFailed = text => signing.test(text);

/** A failure that stays until a person changes something outside the work, so
 * neither another try nor a fix can end it.
 * @param {string} message - What is wrong and what to do
 * @param {object} [details] - Other machine-readable facts
 * @returns {VespiaryError} The error to throw */
export const forPerson = (message, details) =>
  new VespiaryError('E_CONFLICT', message, {
    details: { ...details, person: true },
  });

/** @param {unknown} error - Failure
 * @returns {boolean} Whether `forPerson` made it, so another try is of no use */
export const isForPerson = error =>
  isVespiaryError(error) && /** @type {any} */ (error.details)?.person === true;

/** @param {unknown} error - Failure
 * @returns {boolean} Whether it also ends once a node takes jobs again, so that the same step can pass with the same work, target and settings */
export const awaitsNode = error =>
  isVespiaryError(error) && /** @type {any} */ (error.details)?.node === true;

/** @param {unknown} error - Failure
 * @returns {boolean} Whether only a person can end it */
export const needsPerson = error =>
  isForPerson(error) ||
  (isVespiaryError(error) &&
    (signerFailed(sortingText(error)) || asking.test(error.message)));

/** @param {unknown} error - Failure of a batch
 * @returns {boolean} Whether its checks or its target are at fault, and no member */
export const beyondBatch = error =>
  isVespiaryError(error) &&
  /** @type {any} */ (error.details)?.beyondBatch === true;

/** A job that ended without saying anything about its commit.
 * @param {Lost} work - What happened, and what to do if it keeps happening
 * @returns {VespiaryError} The error to throw */
export const lostWork = ({ what, next }) =>
  conflict(next ? `${what}. ${next}, then retry` : what, { lost: what });

/** @param {unknown} error - Failure
 * @returns {string|undefined} What happened to the job, if it was lost */
export const lostText = error =>
  isVespiaryError(error) ? /** @type {any} */ (error.details)?.lost : undefined;

export const unreviewedParents =
  'Keeping both parents would add commits outside the reviewed range to the target';

/** @param {Entry} e - Stored entry
 * @returns {boolean} Whether a rebuild can address the recorded failure */
export function rebuildFailure(e) {
  const reason = (e.reason ?? '').replace(/^(?:\w*Error:\s*)+/, '');
  return reason.startsWith(unreviewedParents) || missingLockEntry(reason);
}
