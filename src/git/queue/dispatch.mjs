import { MINUTE_MS } from '#core/constants.mjs';

import { settleBatches } from './batch.mjs';
import { isAside, needsReconciliation, resetEntry } from './edit-entry.mjs';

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

/** Nothing is built on work that waits for a person or for a check that never
 * reported.
 * @param {Entry} previous - Work below
 * @param {Entry} e - Follower
 * @param {Set<string>} waiting - Work passed over this time
 * @returns {boolean} Whether the follower still stands on it */
const holds = (previous, e, waiting) =>
  !isAside(previous) &&
  // A conflict repair and its review belong to this exact predecessor.
  // Keep that evidence until the predecessor lands or changes.
  (!waiting.has(previous.id) || Boolean(e.repair)) &&
  previous.candidate === e.base &&
  ['checking', 'needs decision', 'approved', 'landing'].includes(
    previous.state
  );

/** Promote a follower only on the exact commit it prepared against.
 * @param {Lane} lane - Current queue
 * @param {Set<string>} [waiting] - Build independently of these predecessors */
export function restack(lane, waiting = new Set()) {
  settleBatches(lane);
  const byId = new Map(lane.entries.map(e => [e.id, e]));
  for (const [index, e] of lane.entries.entries()) {
    if (!e.stackedOn || e.leader) {
      continue;
    }
    const previous = byId.get(e.stackedOn);
    const landedBelow =
      previous?.state === 'landed' && previous.candidate === e.base;
    if (landedBelow) {
      // What it is built on is the target now, so approvals need that commit.
      e.under = e.base;
    }
    if (!['waiting', 'rebasing', 'checking'].includes(e.state) || landedBelow) {
      delete e.stackedOn;
      delete e.deferred;
      continue;
    }
    if (previous && holds(previous, e, waiting)) {
      continue;
    }
    const reset = resetEntry(e);
    lane.entries[index] = reset;
    byId.set(e.id, reset);
  }
}

/** @param {Entry} entry - Work waiting for a missing report
 * @returns {number|undefined} When its most recent poll finished */
const lastCheckPoll = ({ checksWait }) =>
  checksWait?.polledAt ?? checksWait?.missingAt;

/** Let independent work pass an entry whose required check never reported,
 * without building on it. Work that waits for a person has stepped aside before
 * this. A repair counts only on its target, so repaired work holds the branch.
 * @param {Lane} lane - Working copy of the queue
 * @param {number} now - Leader time
 * @param {Entry|undefined} first - Next in line
 * @returns {{entry:Entry|undefined,waiting:Set<string>}} Selected work and what it passes */
export function selectWork(lane, now, first) {
  /** @type {Set<string>} */
  const waiting = new Set();
  let entry = first;
  while (
    entry &&
    !entry.inFlight &&
    !entry.repair &&
    ['needs decision', 'approved', 'checking'].includes(entry.state)
  ) {
    const polled = lastCheckPoll(entry);
    // A long worker interval can consume the whole cooldown. Still give
    // independent work a turn between polls when there is any.
    if (
      polled === undefined ||
      !(lane.yieldCheckPoll || now - polled < MINUTE_MS)
    ) {
      break;
    }
    waiting.add(entry.id);
    entry = nextEntry(lane, waiting);
  }
  if (waiting.size) {
    restack(lane, waiting);
    entry = nextEntry(lane, waiting);
  }
  if (!entry && first) {
    // Poll the oldest missing report when everyone is waiting.
    entry =
      lane.entries
        .filter(item => waiting.has(item.id))
        .toSorted(
          (a, b) => Number(lastCheckPoll(a)) - Number(lastCheckPoll(b))
        )[0] ?? first;
    waiting.delete(entry.id);
  }
  if (entry?.checksWait?.missingAt !== undefined) {
    lane.yieldCheckPoll = true;
  } else {
    delete lane.yieldCheckPoll;
  }
  return { entry, waiting };
}
