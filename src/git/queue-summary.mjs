/** @import {Lane,Entry} from './merge.mjs' */

/** @param {Entry} entry - Persisted queue row */
export function group({ state }) {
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
  return state === 'waiting' ? 'Waiting' : 'Landing';
}

/** @param {Lane} lane - Ordered queue
 * @param {number} now - Leader time */
export function summary(lane, now) {
  const landed = new Set(
    lane.entries
      .filter(e => ['landed', 'landed-equivalent'].includes(e.state))
      .map(e => e.id)
  );
  let next = false;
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
      status = 'Blocked · paused';
    } else if (category === 'Waiting' && !next) {
      status = 'Next up';
      next = true;
    }
    return { ...e, category, status };
  });
}
