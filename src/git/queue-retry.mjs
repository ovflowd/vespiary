import { conflict, hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { waitingEntry } from './edit-entry.mjs';
import { canAskAgain } from './http.mjs';
import { digest } from './queue-policy.mjs';
/** @import {Lane,Entry} from './merge.mjs' */
/** @import {policyFor} from './queue-policy.mjs' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Policy */

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Stale work
 * @param {number} now - Leader time
 * @param {{cause:string,reason:string,count:number,limit?:number,delay:number}} retry - Retry budget */
function schedule(lane, e, now, { cause, reason, count, limit, delay }) {
  const next = {
    ...waitingEntry(e),
    started: e.started,
    retries: e.retries,
    rebases: e.rebases,
    credentials: e.credentials,
    transportRetries: e.transportRetries,
    cause,
    reason,
    attempt: count + 1,
    limit,
    retryAt: now + delay,
  };
  const at = lane.entries.indexOf(e);
  if (cause === 'target' && count > 1 && at >= 0) {
    // A target that keeps moving must not hold the rest of the lane.
    lane.entries.splice(at, 1);
    next.priority = Math.min(
      e.priority,
      ...lane.entries.filter(o => o.state === 'waiting').map(o => o.priority)
    );
    lane.entries.push(next);
  } else {
    lane.entries[at] = next;
  }
}

/** @param {import("./land.mjs").QueueWork} work - Stale work
 * @param {Policy} policy - Candidate retry settings
 * @param {number} now - Leader time
 * @param {boolean} [candidate] - Integration branch changed */
export function requeue({ lane, entry: e }, policy, now, candidate = false) {
  if (!policy.requeueOnMovedBase) {
    throw conflict('Automatic reintegration disabled');
  }
  const counter = candidate ? 'retries' : 'rebases';
  const count = (e[counter] ?? 0) + 1;
  const limit = policy.maxRetries;
  const delay = Math.min(120000, 5000 * 2 ** (count - 1));
  const start = e.started ?? now;
  if (count > limit) {
    e.cause = 'retry-limit';
    throw conflict(
      candidate
        ? 'Integration branch changed repeatedly'
        : `Target moved outside the queue after ${limit} retries`
    );
  }
  e.started = start;
  e[counter] = count;
  schedule(lane, e, now, {
    count,
    delay,
    limit: limit + 1,
    cause: candidate ? 'candidate' : 'target',
    reason: candidate
      ? 'Integration branch changed'
      : 'Target moved. Rebuilding on the latest tip',
  });
}

const login = /gh could not refresh the login on ([^,\n]+)/i;
// A worker reports only text. Its protection check adds the cause after a colon
// if the host may still answer, or if the login stopped working (401).
const network =
  /git transport failed: network error|cannot verify branch protection for \S+: (?!HTTP 401)|did not answer|HTTP (?:429|5\d\d)|git fetch failed:.*?(?:failed to connect|hung up|timed out|returned error: 5\d\d)|ECONNRESET|ETIMEDOUT|temporarily unavailable|could not resolve host|connection timed out|connection reset|landing lease lost|base moved during reconciliation|integration checkout mismatch/is;

/** @param {unknown} error - Failure
 * @returns {string} What an entry and its alert say about it */
export const reasonOf = error => scrubText(String(error)).slice(0, 500);

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Failed work
 * @param {string} reason - Scrubbed error
 * @param {number} now - Leader time */
function retryLogin(lane, e, reason, now) {
  const node = reason.match(login)?.[1]?.trim();
  if (!node) {
    return false;
  }
  e.account = node;
  e.cause = 'credentials';
  const count = (e.credentials ?? 0) + 1;
  e.credentials = count;
  if (count >= 3) {
    return false;
  }
  schedule(lane, e, now, {
    count,
    limit: 3,
    delay: 60000 * count,
    cause: e.cause,
    reason: `GitHub login refresh failed on ${node}`,
  });
  return true;
}

/** Failures that may pass without a change to the work or its base.
 * @param {unknown} error - Failure
 * @returns {boolean} Whether the same step can work later */
export const transient = error => {
  // An address the settings block reads like a host that is away.
  if (hasErrorCode(error, 'E_UNAVAILABLE')) {
    return canAskAgain(error);
  }
  const reason = reasonOf(error);
  return (
    login.test(reason) ||
    network.test(reason) ||
    // For any other error it says yes, even for a bug in this code.
    (isVespiaryError(error) && canAskAgain(error))
  );
};

/** Failures that follow from the target, the work and the settings alone. An
 * agent that ran out of attempts can still find another answer. */
const settled =
  /^(?:\w*Error: )*(?:Conflicts with |Reviewed changes conflict with target|What would land differs|The result needs another review|The lightweight review rejected|Cannot establish the reviewed range|Keeping both parents|Rebase requires linear|Applying the reviewed range changes nothing|Unsupported deletion|Unsupported conflict|Ambiguous nested|Binary conflict|Unsafe conflict|Conflict exceeds)/;

/** @param {Policy} policy - Queue settings */
const version = policy => digest(JSON.stringify(policy));

/** @param {string} reason - Scrubbed failure
 * @param {Policy} policy - Settings of the failed attempt
 * @returns {string|undefined} Settings with which another try fails the same way */
export const settledWith = (reason, policy) =>
  settled.test(reason) ? version(policy) : undefined;

/** @param {Entry} e - Queue entry
 * @param {Policy} policy - Current settings
 * @returns {boolean} Whether a retry can only repeat the last failure */
export const unchanged = (e, policy) =>
  e.state === 'failed' &&
  e.settled === version(policy) &&
  e.inspected === e.base;

/** Retry only before a write or an ambiguous outcome.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Active work
 * @param {unknown} error - Failure
 * @param {number} now - Leader time */
export function retryTransient(lane, e, error, now) {
  const reason = reasonOf(error);
  if (login.test(reason)) {
    return retryLogin(lane, e, reason, now);
  }
  if (!transient(error)) {
    return false;
  }
  const count = (e.transportRetries ?? 0) + 1;
  if (count >= 3) {
    e.cause = 'retry-limit';
    return false;
  }
  e.transportRetries = count;
  schedule(lane, e, now, {
    count,
    limit: 3,
    delay: count * 60000,
    cause: reason.includes('Integration checkout mismatch')
      ? 'checkout'
      : 'transport',
    reason,
  });
  return true;
}
