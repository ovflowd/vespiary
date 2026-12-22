import { leaderOf } from './batch.mjs';

/** @import {Lane,Entry} from './merge.mjs' */

const pausedStatus = 'Blocked · paused';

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
      category,
      batchWith: together.filter(id => id !== e.id),
      status: position(e, queuedBehind, status),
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
    return `Blocked · ${e.reason || e.state}`;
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
    return `${gate?.stage === 'reviewing' ? 'reviewing' : 'preparing'} check repair ${gate?.attempts} of ${gate?.limit}`;
  }
  return batch.length > 1
    ? `${state} · batch ${batch.indexOf(id) + 1} of ${batch.length}`
    : state;
}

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
