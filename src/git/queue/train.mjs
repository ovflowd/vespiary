import { MINUTE_MS } from '#core/constants.mjs';

import { follower, settleBatches } from './batch.mjs';
import { isAside, needsReconciliation, resetEntry } from './edit-entry.mjs';
import { prioritizeHead, queuedHead } from './head.mjs';
import { check, integrate } from './integration.mjs';
import { transient } from './retry.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { Policy } from './retry.mjs' */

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
 * @param {number} now - Server time
 * @param {Lane} lane - Leased queue
 * @param {Entry|undefined} first - Next in line
 * @returns {{entry:Entry|undefined,waiting:Set<string>}} Selected work and what it passes */
export function selectWork(now, lane, first) {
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

/** End the train after passing older work so it gets the next turn and
 * restack still visits each predecessor before its followers.
 * @param {Lane} lane - Current queue
 * @param {Entry[]} eligible - Work with satisfied dependencies
 * @param {Entry[]} units - Train so far
 * @param {Entry} parent - Last candidate
 * @returns {Entry|undefined} Next entry to prepare */
function nextFollower(lane, eligible, units, parent) {
  /** @param {Entry} row - Possible new follower
   * @returns {boolean} Whether it can start on this parent */
  const ready = row =>
    !row.stackedOn &&
    row.state === 'waiting' &&
    !row.retryAt &&
    !row.unverified &&
    row.deferred !== parent.candidate;
  const first = eligible.find(ready);
  if (!first || lane.entries.indexOf(first) < lane.entries.indexOf(parent)) {
    return;
  }
  return follower(eligible, ready, units);
}

/** Extend the train only while each predecessor has a concrete SHA.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Front of queue
 * @param {Policy} policy - Requirements and depth including the front */
export async function prepareFollowers(
  ctx,
  p,
  { lane, entry, cleanup },
  policy
) {
  if (entry.inFlight || !entry.candidate) {
    return;
  }
  const landed = new Set(
    lane.entries
      .filter(e => ['landed', 'landed-equivalent'].includes(e.state))
      .map(e => e.id)
  );
  let parent = entry;
  const units = [entry];
  let refreshed = false;
  const eligible = lane.entries.filter(
    e =>
      e !== entry &&
      ['waiting', 'checking', 'rebasing'].includes(e.state) &&
      e.depends.every(id => landed.has(id))
  );
  for (
    let depth = 1;
    depth < policy.preparationConcurrency && parent.candidate;
    depth++
  ) {
    const e =
      eligible.find(row => row.stackedOn === parent.id) ??
      nextFollower(lane, eligible, units, parent);
    if (!e || e.retryAt || e.unverified || e.deferred === parent.candidate) {
      break;
    }
    if (e.state === 'waiting') {
      if (!refreshed) {
        await prioritizeHead(ctx, p, { lane, entry }, policy);
        refreshed = true;
      }
      if (queuedHead(lane, entry, ctx.clock.now())) {
        break;
      }
    }
    if (e.state !== 'checking') {
      const ready = await prepare(ctx, p, { lane, entry: e, cleanup }, parent);
      if (!ready) {
        break;
      }
    }
    units.push(e);
    parent = e;
  }
}

/** Commit speculative state only on success, including nested repair records.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork & {leader?:string}} work - Follower, and the batch it joins
 * @param {Entry} parent - Predecessor with a candidate
 * @returns {Promise<boolean>} Whether the follower advanced */
export async function prepare(
  ctx,
  p,
  { lane, entry: e, cleanup, leader },
  parent
) {
  const prepared = {
    ...structuredClone(e),
    stackedOn: parent.id,
    base: parent.candidate,
    under: parent.under ?? parent.base,
    leader,
  };
  const work = { lane, entry: prepared, cleanup };
  try {
    const source = await ctx.services.jobs.get(e.id);
    if (e.state === 'waiting') {
      await integrate(ctx, p, work, source);
    } else {
      await check(ctx, p, source, work);
    }
    if (leader && prepared.state === 'waiting') {
      // An earlier integration still runs, so there is nothing to wait for.
      return false;
    }
    // What the pass deleted, such as an approval, must not stay behind.
    for (const key of Object.keys(e)) {
      if (!(key in prepared)) {
        Reflect.deleteProperty(e, key);
      }
    }
    Object.assign(e, prepared);
    delete e.deferred;
    return true;
  } catch (err) {
    // The failure may disappear if the earlier candidate never lands. Until
    // then a repeat would dispatch the same workers again.
    if (!transient(err)) {
      e.deferred = parent.candidate;
    }
    ctx.log.warn(
      { err, job: e.id },
      'Deferring speculative failure until promotion'
    );
    return false;
  }
}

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
  if (lane.paused || lane.entries.some(needsReconciliation)) {
    return;
  }
  // Repaired work counts only on the target it was made for, so approved work
  // that stood aside does not land past it.
  const repaired = lane.entries.filter(
    e => e.repair && !isAside(e) && working.has(e.state)
  );
  /** @param {Entry} e - Work that stood aside
   * @returns {boolean} Whether it lets repaired work go first */
  const held = e =>
    repaired.some(other => other !== e && (!other.aside || !e.repair));

  return (
    lane.entries.find(e => e.inFlight) ??
    lane.entries.find(e => !e.stackedOn && e.state === 'landing') ??
    lane.entries.find(
      e =>
        !waiting.has(e.id) &&
        !e.stackedOn &&
        !isAside(e) &&
        !(e.aside && held(e)) &&
        working.has(e.state)
    ) ??
    lane.entries.find(
      e =>
        !e.stackedOn &&
        e.state === 'waiting' &&
        e.depends.every(id =>
          lane.entries.some(
            d =>
              d.id === id && ['landed', 'landed-equivalent'].includes(d.state)
          )
        )
    )
  );
}
