import { follower } from './batch.mjs';
import { queuedHead } from './head.mjs';
import { check, integrate } from './integration.mjs';
import { transient } from './retry.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import { Entry, Lane } from './merge.mjs' */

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
  const first = eligible.find(row => !row.stackedOn && row.state === 'waiting');
  if (
    !first ||
    !ready(first) ||
    lane.entries.indexOf(first) < lane.entries.indexOf(parent)
  ) {
    return;
  }
  return follower(eligible, ready, units);
}

/** Extend the train only while each predecessor has a concrete SHA.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Front of queue
 * @param {number} limit - Depth including the front */
export async function prepareFollowers(
  ctx,
  p,
  { lane, entry, cleanup },
  limit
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
  const eligible = lane.entries.filter(
    e =>
      e !== entry &&
      !(e.state === 'waiting' && queuedHead(lane, entry, ctx.clock.now())) &&
      ['waiting', 'checking', 'rebasing'].includes(e.state) &&
      e.depends.every(id => landed.has(id))
  );
  for (let depth = 1; depth < limit && parent.candidate; depth++) {
    const e =
      eligible.find(row => row.stackedOn === parent.id) ??
      nextFollower(lane, eligible, units, parent);
    if (!e || e.retryAt || e.unverified || e.deferred === parent.candidate) {
      break;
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
