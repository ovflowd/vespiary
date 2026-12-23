import { conflict, hasErrorCode } from '#core/errors.mjs';

import { sortEntries } from './edit-entry.mjs';
import { digest, laneFor } from './queue-policy.mjs';
import { dismissWorkers } from './queue-state.mjs';
import { group } from './queue-summary.mjs';
import { pushed, restart, underTerms } from './queue-terms.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

const ns = 'merge.queue';

/** Up to 0.3.0-rc.5 the key was a digest of the settings, so every change of
 * them started another queue and left the last one behind. */
const former = /^[a-f0-9]{64}$/;

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue of an earlier release
 * @returns {Promise<string>} Digest of the remote its work was pushed to, or nothing if no job is left to tell */
async function sourceOf(ctx, lane) {
  for (const { id } of lane.entries) {
    try {
      const job = await ctx.services.jobs.get(id);
      if (typeof job.metadata.mergeSource === 'string') {
        return job.metadata.mergeSource;
      }
    } catch (error) {
      if (!hasErrorCode(error, 'E_NOT_FOUND')) {
        throw error;
      }
    }
  }
  return '';
}

/** @param {Lane} lane - Queue
 * @returns {number} Its latest review */
const latest = lane => Math.max(0, ...lane.entries.map(e => e.reviewedAt));

/** @param {Entry} e - Work in a queue
 * @returns {boolean} Whether the target has it */
const landed = e => ['landed', 'landed-equivalent'].includes(e.state);

/** @param {Entry} e - Leader or member of a push
 * @returns {string} Its leader */
const pushOf = e => e.leader ?? e.id;

/** One push carries a whole batch. It is over once any of its work landed in a
 * newer queue, and only a comparison with the target can tell about the rest.
 * @param {Lane} lane - Queue
 * @param {Map<string,{e:Entry}>} newer - Work in newer queues
 * @returns {{open:Set<Entry>,entries:Entry[]}} The pushes nobody knows the end of, and the work, free of those that are over */
function settlePushes(lane, newer) {
  const open = pushed(lane);
  const over = new Set(
    [...open].flatMap(e => {
      const known = newer.get(e.id);
      return known && landed(known.e) ? [pushOf(e)] : [];
    })
  );
  const entries = lane.entries.map(e => {
    if (!open.has(e) || !over.has(pushOf(e))) {
      return e;
    }
    open.delete(e);
    return restart(e);
  });
  return { open, entries };
}

/** The same job can be in several queues. An open push or a landing is a fact,
 * and otherwise the newest queue knows best.
 * @param {Lane[]} lanes - Newest first
 * @returns {Entry[]} One entry per job */
function combine(lanes) {
  /** @type {Map<string,{e:Entry,weight:number}>} */
  const found = new Map();
  for (const lane of lanes) {
    const { open, entries } = settlePushes(lane, found);
    for (const e of entries) {
      const weight = open.has(e) ? 2 : Number(landed(e));
      if (weight > (found.get(e.id)?.weight ?? -1)) {
        found.set(e.id, { e, weight });
      }
    }
  }
  const work = [...found.values()].map(({ e }) => e);
  sortEntries(work);
  return work;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{base:string,terms:string}} target - Branch and digest of the current settings
 * @returns {Promise<Lane[]>} Queues left behind, the one in use until the update first */
async function leftBehind(ctx, p, { base, terms }) {
  const { kv } = ctx.services;
  const source = digest(p.source);
  /** @type {Lane[]} */
  const rows = [];
  const keys = await kv.keys(ns);
  for (const key of keys.filter(name => former.test(name))) {
    /** @type {Lane|undefined} */
    const lane = await kv.get(ns, key);
    if (lane?.project !== p.id || lane.base !== base) {
      continue;
    }
    // Only the current settings lead to a key that names this remote.
    let from = source;
    if (key !== terms) {
      from = await sourceOf(ctx, lane);
    }
    if (from === source) {
      rows.push(lane);
    }
  }
  return rows.toSorted(
    (a, b) =>
      Number(b.key === terms) - Number(a.key === terms) || latest(b) - latest(a)
  );
}

/** The queue closes a failure alert when its entry moves on, which nobody saw
 * in a queue that was left behind.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane[]} lanes - Queues as they were
 * @param {Entry[]} entries - What became of their work */
async function settleAlerts(ctx, lanes, entries) {
  const known = new Map(entries.map(e => [e.id, e]));
  for (const { id, alerted } of lanes.flatMap(lane => lane.entries)) {
    const e = known.get(id);
    if (!alerted || !e) {
      continue;
    }
    if (group(e) === 'Retired') {
      delete e.alerted;
      await ctx.services.eventsLog.endAlerts(
        { kind: 'merge.failure', jobId: id },
        'Merge issue cleared'
      );
    } else {
      e.alerted ??= alerted;
    }
  }
}

/** Bring back the queues that earlier releases left behind when somebody
 * changed the settings. Only the holder of the worker lease may do this.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {string} base - Target branch */
export async function adoptQueues(ctx, p, base) {
  const { kv, eventsLog } = ctx.services;
  const { key, terms } = await laneFor(ctx, p, base);
  const rows = await leftBehind(ctx, p, { base, terms });
  if (!rows.length) {
    return;
  }
  /** @type {Lane|undefined} */
  const stored = await kv.get(ns, key);
  const lanes = [
    ...(stored ? [stored] : []),
    ...rows.map(lane => ({ ...lane, terms: lane.key })),
  ].map(lane => underTerms(lane, terms));
  const [first] = lanes;
  const used = lanes.filter(lane => [key, terms].includes(lane.key));
  const flags = used.length ? used : [first];
  /** @type {Lane} */
  const next = {
    ...first,
    key,
    paused: flags.some(lane => lane.paused),
    pauseReason: flags.find(lane => lane.pauseReason)?.pauseReason,
    automatic: flags.find(lane => lane.automatic !== undefined)?.automatic,
    grant: flags.find(lane => lane.grant)?.grant,
    // The stored records must stay as read until they are replaced.
    entries: structuredClone(combine(lanes)),
  };
  await kv.transaction(async () => {
    await settleAlerts(ctx, lanes, next.entries);
    const saved = await kv.compareAndSet(ns, key, stored, next);
    if (!saved) {
      throw conflict('Queue changed');
    }
    for (const lane of rows) {
      const taken = await kv.compareAndSet(ns, lane.key, lane, undefined);
      if (!taken) {
        throw conflict('Queue changed');
      }
    }
    await dismissWorkers(ctx, stored ? [stored, ...rows] : rows, next);
    await eventsLog.append('merge.updated');
  });
}
