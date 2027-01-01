import { conflict } from '#core/errors.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { checkIncident } from './check-incidents.mjs';
import { QUEUE_NAMESPACE } from './constants.mjs';
import { declinedAfter } from './declined.mjs';
import { sortEntries } from './edit-entry.mjs';
import { settled } from './grant-basis.mjs';
import { leftBehind } from './legacy-lanes.mjs';
import { laneFor } from './policy.mjs';
import {
  dismissWorkers,
  requestsOf,
  saveLane,
  withdrawRequests,
} from './state.mjs';
import { group } from './summary.mjs';
import { pushed, restart, underTerms } from './terms.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Lane, Entry } from './types.d.ts' */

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
const settlePushes = (lane, newer) => {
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
};

/** The same job can be in several queues. An open push or a landing is a fact,
 * and otherwise the newest queue knows best.
 * @param {Lane[]} lanes - Newest first
 * @returns {Entry[]} One entry per job */
const combine = lanes => {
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
};

/** What a decision about the queue takes back in an earlier one. A pause and a
 * new grant win there by themselves. The choice of automatic enrollment is a
 * setting of the project now, which a choice that 0.3 stored in a queue would
 * win over.
 * @type {Record<string,Partial<Lane>|undefined>} */
const OVERRULED = {
  resume: { paused: false, pauseReason: undefined, stoppedItself: undefined },
  revoke: { grant: undefined },
  automatic: { automatic: undefined },
  manual: { automatic: undefined },
};

/** Somebody can decide about a queue in the first seconds after an update,
 * before the ones of an earlier release are back. Those must not undo it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {{old:Lane,lane:Lane,action:string}} change - Queue as read, as it is
 * now, and what was asked for */
export async function saveControl(ctx, p, { old, lane, action }) {
  const overruled = OVERRULED[action];
  if (!overruled) {
    await saveLane(ctx, old, lane);
    return;
  }
  const { kv } = ctx.services;
  const { formerKey } = await laneFor(ctx, p, lane.base);
  const rows = await leftBehind(ctx, p, { base: lane.base, formerKey });
  await kv.transaction(async () => {
    for (const row of rows) {
      const next = { ...row, ...overruled };
      if (action === 'revoke') {
        next.declined = declinedAfter(row, row.grant);
      }
      const saved = await kv.compareAndSet(QUEUE_NAMESPACE, row.key, row, next);
      if (!saved) {
        throw conflict('Queue changed');
      }
    }
    await saveLane(ctx, old, lane);
  });
}

/** The queue closes a failure alert when its entry moves on, which nobody saw
 * in a queue that was left behind.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane[]} lanes - Queues as they were
 * @param {Entry[]} entries - What became of their work */
const settleAlerts = async (ctx, lanes, entries) => {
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
};

/** @param {Lane[]} lanes - Queues of one branch, as stored
 * @param {{terms:string,basis:Record<string,string>}} current - Settings in force
 * @param {number} now - Server time
 * @returns {Lane[]} Them as those leave them, with why a grant ended */
const underCurrent = (lanes, { terms, basis }, now) =>
  lanes.map(lane => {
    const next = underTerms(lane, terms);
    return { ...next, grantEnded: settled(next.grantEnded, basis, now) };
  });

/** Project what adoption will keep so a read sees the same entries and pause.
 * @param {Awaited<ReturnType<typeof laneFor>>} identity - Current queue and terms
 * @param {Lane | undefined} stored - Current queue as stored
 * @param {Lane[]} rows - At least one adoptable legacy queue, newest first
 * @param {number} now - Server time
 * @returns {{lanes: Lane[], next: Lane}} The lanes under current terms and the combined queue */
export function projectAdoption(
  { key, terms, formerKey, base, basis },
  stored,
  rows,
  now
) {
  const lanes = underCurrent(
    [...(stored ? [stored] : []), ...rows.map(r => ({ ...r, terms: r.key }))],
    { terms, basis },
    now
  );
  const [first] = lanes;
  // The queue in use keeps its pause and its choices. Its grant and its open
  // work count only if the terms are still the ones it was stored under.
  const used = lanes.filter(lane => [key, formerKey].includes(lane.key));
  const flags = used.length ? used : [first];
  const paused = flags.filter(lane => lane.paused);
  // What an owner left out stays out, from whichever queue it was.
  const declined = lanes.flatMap(lane => declinedAfter(lane, lane.grant) ?? []);
  /** @type {Lane} */
  const next = {
    ...first,
    declined: declined.length ? [...new Set(declined)] : undefined,
    base,
    key,
    paused: paused.length > 0,
    // Somebody's own pause among them stays theirs.
    stoppedItself:
      (paused.length > 0 && paused.every(lane => lane.stoppedItself)) ||
      undefined,
    pauseReason: flags.find(lane => lane.pauseReason)?.pauseReason,
    automatic: flags.find(lane => lane.automatic !== undefined)?.automatic,
    grant: flags.find(lane => lane.grant)?.grant,
    // The stored records must stay as read until they are replaced.
    entries: structuredClone(combine(lanes)),
  };
  return { lanes, next };
}

/** Bring back the queues that earlier releases left behind when somebody
 * changed the settings. Only the holder of the worker lease may do this.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {string} target - Target branch */
export async function adoptQueues(ctx, p, target) {
  const { kv, eventsLog } = ctx.services;
  const identity = await laneFor(ctx, p, target);
  const { key } = identity;
  const rows = await leftBehind(ctx, p, identity);
  if (!rows.length) {
    return;
  }
  /** @type {Lane|undefined} */
  const stored = await kv.get(QUEUE_NAMESPACE, key);
  const { lanes, next } = projectAdoption(
    identity,
    stored,
    rows,
    ctx.clock.now()
  );
  await kv.transaction(async () => {
    await settleAlerts(ctx, lanes, next.entries);
    const prior = [
      ...(stored?.entries ?? []),
      ...rows.flatMap(row => row.entries),
    ];
    await checkIncident(ctx, prior, next);
    const saved = await kv.compareAndSet(QUEUE_NAMESPACE, key, stored, next);
    if (!saved) {
      throw conflict('Queue changed');
    }
    for (const lane of rows) {
      const taken = await kv.compareAndSet(
        QUEUE_NAMESPACE,
        lane.key,
        lane,
        undefined
      );
      if (!taken) {
        throw conflict('Queue changed');
      }
    }
    await dismissWorkers(ctx, stored ? [stored, ...rows] : rows, next);
    await eventsLog.append('merge.updated', {
      subject: { kind: 'project', id: p.id },
    });
  });
}

/** Withdraw the landing requests that no queue knows. An older release may have
 * asked while the newer one was away, and nobody could answer that any more.
 * Only the holder of the worker lease may do this, before it asks anything
 * itself.
 * @param {ModuleContext} ctx - Leader */
export async function closeForgotten(ctx) {
  const { approvals, kv } = ctx.services;
  // The requests first: one is saved together with its entry.
  const open = await approvals.pending();
  const refs = new Set(
    open.filter(item => decisionDetail(item).landing).map(({ ref }) => ref)
  );
  if (!refs.size) {
    return;
  }
  const keys = await kv.keys(QUEUE_NAMESPACE);
  for (const key of keys) {
    /** @type {Lane|undefined} */
    const lane = await kv.get(QUEUE_NAMESPACE, key);
    for (const ref of lane ? requestsOf(lane) : []) {
      refs.delete(ref);
    }
  }
  await withdrawRequests(ctx, refs);
}
