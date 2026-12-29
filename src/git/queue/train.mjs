import { MINUTE_MS } from '#core/constants.mjs';

import { settleBatches } from './batch.mjs';
import { resetEntry } from './edit-entry.mjs';
import { check, integrate } from './integration.mjs';
import { waitingForPerson } from './landing-decision.mjs';
import { nextEntry } from './merge.mjs';
import { transient } from './retry.mjs';

/** @import { Policy } from './retry.mjs' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import { Entry, Lane } from './merge.mjs' */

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
    if (
      !['waiting', 'rebasing', 'checking'].includes(e.state) ||
      (previous?.state === 'landed' && previous.candidate === e.base)
    ) {
      delete e.stackedOn;
      delete e.deferred;
      continue;
    }
    if (
      previous &&
      // A conflict repair and its review belong to this exact predecessor.
      // Keep that evidence until the predecessor lands or changes.
      (!waiting.has(previous.id) || e.repair) &&
      previous.candidate === e.base &&
      ['checking', 'needs decision', 'approved', 'landing'].includes(
        previous.state
      )
    ) {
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

/** Let independent work pass a request without ever building on an
 * unapproved commit. Keep inspecting the remote when everyone waits.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Leased queue
 * @param {Policy} policy - Approval rules
 * @returns {Promise<{entry:Entry|undefined,waiting:Set<string>}>} Selected work and skipped leaders */
export async function selectWork(ctx, lane, policy) {
  const waiting = new Set();
  const first = nextEntry(lane);
  let entry = first;
  while (
    entry &&
    !entry.inFlight &&
    ['needs decision', 'approved', 'checking'].includes(entry.state)
  ) {
    const missing = lastCheckPoll(entry);
    let blocked;
    if (missing === undefined) {
      blocked = await waitingForPerson(ctx, lane, entry, policy);
    } else {
      // A long worker interval can consume the whole cooldown. Still give
      // independent work a turn between polls when there is any.
      blocked = lane.yieldCheckPoll || ctx.clock.now() - missing < MINUTE_MS;
    }
    if (!blocked) {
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
        .filter(
          item =>
            waiting.has(item.id) && item.checksWait?.missingAt !== undefined
        )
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
  const eligible = lane.entries.filter(
    e =>
      e !== entry &&
      ['waiting', 'checking', 'rebasing'].includes(e.state) &&
      e.depends.every(id => landed.has(id))
  );
  for (let depth = 1; depth < limit && parent.candidate; depth++) {
    const e =
      eligible.find(row => row.stackedOn === parent.id) ??
      eligible.find(row => !row.stackedOn);
    if (
      !e ||
      e.retryAt ||
      e.unverified ||
      e.deferred === parent.candidate ||
      (!e.stackedOn && e.state !== 'waiting')
    ) {
      break;
    }
    if (e.state !== 'checking') {
      const ready = await prepare(ctx, p, { lane, entry: e, cleanup }, parent);
      if (!ready) {
        break;
      }
    }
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
