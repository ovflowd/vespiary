import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';

import { leaderOf } from './batch.mjs';

/** @import {Lane,Entry} from './merge.mjs' */

const pausedStatus = 'Blocked · paused';

/** The executor's report that a range changed nothing. */
export const rawReport = /^INTEGRATED\s+EQUIVALENCE: COMPLETE/;
export const unconfirmed =
  'Applying the reviewed range changes nothing, but the queue cannot confirm that the target contains it. Inspect the target, then retry or remove the entry';

/** Earlier releases stored the error class and the executor's raw report.
 * @param {string} reason - Stored failure */
export const readable = reason => {
  const text = reason.replace(/^(?:\w*Error:\s*)+/, '');
  return rawReport.test(text) ? unconfirmed : text;
};

/** @param {unknown} error - Failure to store on an entry */
export const failureText = error =>
  cutText(
    readable(scrubText(error instanceof Error ? error.message : String(error))),
    500
  );

/** @param {Entry} entry - Persisted queue row */
export function group({ state, stackedOn, leader }) {
  if (
    [
      'removed',
      'retired',
      'superseded',
      'landed-equivalent',
      'landed',
    ].includes(state)
  ) {
    return 'Retired';
  }
  if (
    ['failed', 'unknown: verify', 'needs verification', 'blocked'].includes(
      state
    )
  ) {
    return 'Failed';
  }
  return state === 'waiting' || (stackedOn && !leader) ? 'Waiting' : 'Landing';
}

/** @param {Lane} lane - Ordered queue
 * @param {number} now - Leader time */
export function summary(lane, now) {
  const landed = new Set(
    lane.entries
      .filter(e => ['landed', 'landed-equivalent'].includes(e.state))
      .map(e => e.id)
  );
  /** @type {Map<string,number>} */
  const places = new Map();
  return lane.entries.map(e => {
    const category = group(e);
    const missing = e.depends.filter(id => !landed.has(id));
    const together = leaderOf(lane, e).batch?.ids ?? [];
    const status = describe(e, { category, missing, together, now, lane });
    // Members of a batch share a place, and a repair holds nobody up.
    const place = leaderOf(lane, e).id;
    const inLine =
      ['Landing', 'Waiting'].includes(category) &&
      !missing.length &&
      e.state !== 'repairing';
    if (inLine && !places.has(place)) {
      places.set(place, places.size);
    }
    const queuedBehind = inLine ? Number(places.get(place)) : 0;
    return {
      ...e,
      ...(e.reason && { reason: readable(e.reason) }),
      category,
      batchWith: together.filter(id => id !== e.id),
      status:
        position(e, queuedBehind, status) + mostly(e, category, lane.base),
      queuedBehind,
    };
  });
}

/** @param {Entry} e - Current entry
 * @param {{category:string,missing:string[],together:string[],now:number,lane:Lane}} context - Its place in the queue
 * @returns {string} Why it waits, or how far it got */
function describe(e, { category, missing, together, now, lane }) {
  if (
    category === 'Failed' ||
    e.state === 'needs decision' ||
    (e.retryAt ?? 0) > now
  ) {
    return `Blocked · ${e.reason ? readable(e.reason) : e.state}`;
  }
  if (category === 'Landing') {
    return `In progress · ${progress(e, together)}`;
  }
  if (category !== 'Waiting') {
    return e.state === 'landed-equivalent' ? 'already landed' : '';
  }
  if (missing.length) {
    return `Blocked · after ${missing.join(', ')}`;
  }
  if (lane.paused) {
    return [pausedStatus, lane.pauseReason].filter(Boolean).join(': ');
  }
  return e.solo ? 'Next up · on its own' : 'Next up';
}

/** @param {Entry} e - Active entry
 * @param {string[]} batch - Members that land together */
function progress({ id, state, gate }, batch) {
  if (state === 'repairing') {
    return `${gate?.stage === 'reviewing' ? 'reviewing' : 'preparing'} a check repair`;
  }
  return batch.length > 1
    ? `${state} · batch ${batch.indexOf(id) + 1} of ${batch.length}`
    : state;
}

/** @param {Entry} e - Queue entry
 * @param {string} category - Its group
 * @param {string} base - Target branch
 * @returns {string} Suffix for open work the target holds in large part */
const mostly = ({ overlap }, category, base) =>
  overlap && category !== 'Retired'
    ? ` · Mostly on ${base}: ${overlap.contained} of ${overlap.files} files`
    : '';

/** @param {Entry} entry - Current job
 * @param {number} ahead - Earlier candidates
 * @param {string} status - Details for blocked and running jobs */
function position(entry, ahead, status) {
  if (entry.state === 'landing') {
    return `landing: ${entry.id}`;
  }
  if (!ahead) {
    return status;
  }
  const detail =
    entry.retryAt || status.startsWith(pausedStatus) ? ` · ${status}` : '';
  return `queued behind ${ahead}${detail}`;
}
