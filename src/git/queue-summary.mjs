/** @import {Lane,Entry} from './merge.mjs' */

const pausedStatus = 'Blocked · paused';

/** @param {Entry} entry - Persisted queue row */
export function group({ state, stackedOn }) {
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
  return state === 'waiting' || stackedOn ? 'Waiting' : 'Landing';
}

/** @param {Lane} lane - Ordered queue
 * @param {number} now - Leader time */
export function summary(lane, now) {
  const landed = new Set(
    lane.entries
      .filter(e => ['landed', 'landed-equivalent'].includes(e.state))
      .map(e => e.id)
  );
  let ahead = 0;
  return lane.entries.map(e => {
    const category = group(e);
    const missing = e.depends.filter(id => !landed.has(id));
    let status = '';
    if (
      category === 'Failed' ||
      e.state === 'needs decision' ||
      (e.retryAt ?? 0) > now
    ) {
      status = `Blocked · ${e.reason || e.state}`;
    } else if (category === 'Waiting' && missing.length) {
      status = `Blocked · after ${missing.join(', ')}`;
    } else if (category === 'Landing') {
      status = `In progress · ${e.state}`;
    } else if (category === 'Waiting' && lane.paused) {
      status = pausedStatus;
    } else if (category === 'Waiting') {
      status = 'Next up';
    } else if (e.state === 'landed-equivalent') {
      status = 'already landed';
    }
    const queuedBehind =
      ['Landing', 'Waiting'].includes(category) && !missing.length
        ? ahead++
        : 0;
    return {
      ...e,
      category,
      status: position(e, queuedBehind, status),
      queuedBehind,
    };
  });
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
  const detail = entry.retryAt || status === pausedStatus ? ` · ${status}` : '';
  return `queued behind ${ahead}${detail}`;
}
