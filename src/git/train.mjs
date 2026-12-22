import { waitingEntry } from './edit-entry.mjs';
import { check, integrate } from './integration.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import {Lane} from './merge.mjs' */

/** Promote a follower only on the exact commit it prepared against.
 * @param {Lane} lane - Current queue */
export function restack(lane) {
  const byId = new Map(lane.entries.map(e => [e.id, e]));
  for (const [index, e] of lane.entries.entries()) {
    if (!e.stackedOn) {
      continue;
    }
    const previous = byId.get(e.stackedOn);
    if (
      !['waiting', 'rebasing', 'checking'].includes(e.state) ||
      (previous?.state === 'landed' && previous.candidate === e.base)
    ) {
      delete e.stackedOn;
      continue;
    }
    if (
      previous &&
      previous.candidate === e.base &&
      ['checking', 'needs decision', 'approved', 'landing'].includes(
        previous.state
      )
    ) {
      continue;
    }
    const { rebases, retries, credentials, transportRetries } = e;
    const reset = {
      ...waitingEntry(e),
      rebases,
      retries,
      credentials,
      transportRetries,
    };
    lane.entries[index] = reset;
    byId.set(e.id, reset);
  }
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
      (!e.stackedOn && e.state !== 'waiting')
    ) {
      break;
    }
    if (e.state !== 'checking') {
      const prepared = { ...e, stackedOn: parent.id, base: parent.candidate };
      const work = { lane, entry: prepared, cleanup };
      try {
        const source = await ctx.services.jobs.get(e.id);
        if (e.state === 'waiting') {
          await integrate(ctx, p, work, source);
        } else {
          await check(ctx, p, source, work);
        }
        Object.assign(e, prepared);
      } catch (err) {
        // The failure may disappear if the earlier candidate never lands.
        ctx.log.warn(
          { err, job: e.id },
          'Deferring speculative failure until promotion'
        );
        break;
      }
    }
    parent = e;
  }
}
