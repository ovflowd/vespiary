import { conflict, hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import { errorKind } from '#executor/failure-kind.mjs';
import { sortingText } from '#executor/git-said.mjs';

import { canAskAgain } from '../http.mjs';
import { RequiredCIFailed } from '../required-ci.mjs';
import { waitingEntry } from './edit-entry.mjs';
import {
  awaitsNode,
  isForPerson,
  login,
  lostText,
  passing,
} from './failure-cause.mjs';
import { digest } from './policy.mjs';
import { accept } from './recall.mjs';
import { failedAttempts } from './repair-policy.mjs';
import { failureText } from './summary.mjs';

/** @import { QueueWork } from './land.mjs' */
/** @import {Lane,Entry} from './merge.mjs' */
/** @import {policyFor} from './policy.mjs' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Policy */

/** Rebuilds on a moved target for each retry that `maxRetries` allows. */
export const TARGET_RETRIES = 5;

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Stale work
 * @param {number} now - Leader time
 * @param {{cause:string,reason:string,count:number,limit?:number,delay:number}} retry - Retry budget */
function schedule(lane, e, now, { cause, reason, count, limit, delay }) {
  if (e.state === 'approved' || e.state === 'landing') {
    accept(e);
  }
  const next = {
    ...waitingEntry(e),
    started: e.started,
    retries: e.retries,
    rebases: e.rebases,
    credentials: e.credentials,
    transportRetries: e.transportRetries,
    repairSpent: failedAttempts(e.repair) ?? e.repairSpent,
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

/** @param {QueueWork & {why?:string}} work - Stale work, and what made it start
 * over, if nothing moved
 * @param {Policy} policy - Candidate retry settings
 * @param {number} now - Leader time
 * @param {boolean} [candidate] - Integration branch changed */
export function requeue(
  { lane, entry: e, why },
  policy,
  now,
  candidate = false
) {
  if (!policy.requeueOnMovedBase) {
    throw conflict(why ?? 'Automatic reintegration disabled');
  }
  const counter = candidate ? 'retries' : 'rebases';
  const count = (e[counter] ?? 0) + 1;
  // Work that waits for a moving target is not at fault, so it gets longer.
  const limit = candidate
    ? policy.maxRetries
    : policy.maxRetries * TARGET_RETRIES;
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
    reason:
      why ??
      (candidate
        ? 'Integration branch changed'
        : 'Target moved. Rebuilding on the latest tip'),
  });
}

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Failed work
 * @param {string} reason - Scrubbed error
 * @param {number} now - Leader time
 * @returns {boolean} True when a credential retry has been scheduled.
 */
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
  if (error instanceof RequiredCIFailed) {
    return false;
  }
  // An address the settings block reads like a host that is away.
  if (hasErrorCode(error, 'E_UNAVAILABLE')) {
    return canAskAgain(error);
  }
  // It can quote a text that would pass for a network error.
  if (isForPerson(error)) {
    return false;
  }
  return (
    lostText(error) !== undefined ||
    passing(failureText(error)) ||
    // A message has the first line of what Git wrote, the error has it all.
    passing(sortingText(error)) ||
    // This daemon's own disk or Git, before a job was involved.
    errorKind(error) !== undefined ||
    // For any other error it says yes, even for a bug in this code.
    (isVespiaryError(error) && canAskAgain(error))
  );
};

/** Failures that follow from the target, the work and the settings alone. An
 * agent that ran out of attempts can still find another answer. */
const settled =
  /^(?:\w*Error: )*(?:Conflicts with |Reviewed changes conflict with target|What would land differs|The result needs another review|The lightweight review rejected|Cannot establish the reviewed range|Keeping both parents|Rebase requires linear|Applying the reviewed range changes nothing|Unsupported deletion|Unsupported conflict|Ambiguous nested|Binary conflict|Unsafe conflict|Conflict exceeds)/;

/**
 * @param {Policy} policy - Queue settings
 * @returns {string}
 * A digest that changes when the effective lane policy changes.
 */
const version = policy => digest(JSON.stringify(policy));

/** @param {string} reason - Scrubbed failure
 * @param {Policy} policy - Settings of the failed attempt
 * @param {unknown} [error] - The failure itself, which may also end once a node takes jobs again
 * @returns {string|undefined} Settings with which another try fails the same way */
export const settledWith = (reason, policy, error) =>
  settled.test(reason) && !awaitsNode(error) ? version(policy) : undefined;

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
 * @param {number} now - Leader time
 * @returns {boolean} True when a retry was recorded for this failure.
 */
export function retryTransient(lane, e, error, now) {
  const reason = failureText(error);
  if (!(error instanceof RequiredCIFailed) && login.test(reason)) {
    return retryLogin(lane, e, reason, now);
  }
  if (!transient(error)) {
    return false;
  }
  const lost = lostText(error);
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
    reason: lost ? `${lost}. Retrying.` : reason,
  });
  return true;
}

/** @param {Entry} entry - Next work, whose wait is over */
export function assertReady(entry) {
  delete entry.retryAt;
  if (entry.unverified) {
    throw conflict(entry.unverified);
  }
}
