import { conflict } from '#core/errors.mjs';

import { waitingEntry } from './edit-entry.mjs';
/** @import {Lane,Entry} from './merge.mjs' */
/** @import {policyFor} from './queue-policy.mjs' */
/** @typedef {Awaited<ReturnType<typeof policyFor>>} Policy */

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Stale work
 * @param {number} now - Leader time
 * @param {{cause:string,reason:string,count:number,limit:number,delay:number}} retry - Retry budget */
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
  lane.entries.splice(lane.entries.indexOf(e), 1);
  lane.entries.unshift(next);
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
  const limit = candidate ? policy.maxRetries : 8;
  const delay = candidate ? 0 : Math.min(120000, 5000 * 2 ** (count - 1));
  const start = e.started ?? now;
  if (count > limit || (!candidate && now + delay > start + 1800000)) {
    e.cause = 'retry-limit';
    throw conflict(
      candidate
        ? 'Candidate changed too many times'
        : 'Target kept moving. Retry when the branch is quieter.'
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

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Failed work
 * @param {string} reason - Scrubbed error
 * @param {number} now - Leader time */
function retryLogin(lane, e, reason, now) {
  const node = reason
    .match(/gh could not refresh the login on ([^,\n]+)/i)?.[1]
    ?.trim();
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

/** Retry only before a write or an ambiguous outcome.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Active work
 * @param {string} reason - Scrubbed failure
 * @param {number} now - Leader time */
export function retryTransient(lane, e, reason, now) {
  if (retryLogin(lane, e, reason, now)) {
    return true;
  }
  if (
    !/git transport failed: network error|ECONNRESET|ETIMEDOUT|temporarily unavailable/i.test(
      reason
    )
  ) {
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
    cause: 'network',
    reason: 'Could not reach the Git host',
  });
  return true;
}
