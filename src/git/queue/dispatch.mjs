import { isAside, needsReconciliation } from './edit-entry.mjs';

/** @import { Entry, Lane } from './types.d.ts' */

/** The states of work that the queue has started on. */
const working = new Set([
  'checking',
  'rebasing',
  'landing',
  'approved',
  'needs decision',
]);

/**
 * @param {Lane} lane - Current queue
 * @param {Set<string>} [waiting] - Work passed over because a check never reported
 * @returns {Entry | undefined}
 * The eligible queue entry, or undefined when the lane has no available work.
 */
export function nextEntry(lane, waiting = new Set()) {
  const first = dispatchOrder(lane, waiting).next();
  return first.done ? undefined : first.value;
}

/** Visit the entries the dispatcher can select, in precedence order.
 * @param {Lane} lane - Current queue
 * @param {Set<string>} [waiting] - Work passed over because a check never reported
 * @returns {Generator<Entry,void,unknown>} Dispatch candidates */
export function* dispatchOrder(lane, waiting = new Set()) {
  if (lane.paused || lane.entries.some(needsReconciliation)) {
    return;
  }
  yield* lane.entries.filter(e => e.inFlight);
  const unstacked = lane.entries.filter(e => !e.inFlight && !e.stackedOn);
  yield* unstacked.filter(e => e.state === 'landing');
  // Repaired work counts only on the target it was made for, so approved work
  // that stood aside does not land past it.
  const repaired = lane.entries.filter(
    e => e.repair && !isAside(e) && working.has(e.state)
  );
  /** @param {Entry} e - Work that stood aside
   * @returns {boolean} Whether it lets repaired work go first */
  const held = e =>
    repaired.some(other => other !== e && (!other.aside || !e.repair));

  yield* unstacked.filter(
    e =>
      e.state !== 'landing' &&
      !waiting.has(e.id) &&
      !isAside(e) &&
      !(e.aside && held(e)) &&
      working.has(e.state)
  );
  const landed = new Set(
    lane.entries
      .filter(e => ['landed', 'landed-equivalent'].includes(e.state))
      .map(e => e.id)
  );
  yield* unstacked.filter(
    e => e.state === 'waiting' && e.depends.every(id => landed.has(id))
  );
}
