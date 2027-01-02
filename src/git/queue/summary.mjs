/** @import { Repair } from './types.d.ts' */
/** @import { Batch } from './batch.mjs' */
/** @import { Gate } from './gate-repair.mjs' */
/** @import { Coverage } from './containment.mjs' */

import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';

import { leaderOf } from './batch.mjs';
import { dispatchOrder, nextEntry, selectWork } from './dispatch.mjs';
import { isAside } from './edit-entry.mjs';

/** @import {Lane,Entry} from './merge.mjs' */

const pausedStatus = 'Blocked · paused';

/** The executor's report that a range changed nothing. */
export const rawReport = /^INTEGRATED\s+EQUIVALENCE: COMPLETE/;
export const unconfirmed =
  'Applying the reviewed range changes nothing, but the queue cannot confirm that the target contains it. Inspect the target, then retry or remove the entry';

/** Earlier releases stored the error class and the executor's raw report.
 * @param {string} reason - Stored failure
 * @returns {string} A user-facing explanation with legacy prefixes removed.
 */
export const readable = reason => {
  const text = reason.replace(/^(?:\w*Error:\s*)+/, '');
  return rawReport.test(text) ? unconfirmed : text;
};

/**
 * @param {unknown} error - Failure to store on an entry
 * @returns {string} A scrubbed explanation capped at the queue's storage limit.
 */
export const failureText = error =>
  cutText(
    readable(scrubText(error instanceof Error ? error.message : String(error))),
    500
  );

/**
 * @param {Entry} entry - Persisted queue row
 * @returns {'Retired' | 'Failed' | 'Waiting' | 'Landing'}
 * The presentation category independent of the entry's internal state name.
 */
export function group({ state, stackedOn, leader }) {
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
  return state === 'waiting' || (stackedOn && !leader) ? 'Waiting' : 'Landing';
}

/** Preview dispatch without changing the saved train or taking a poll turn.
 * @param {Lane} lane - Current queue
 * @param {number} now - Leader time
 * @returns {{lane:Lane} & ReturnType<typeof selectWork>} Projected dispatch */
export function previewDispatch(lane, now) {
  const projected = structuredClone(lane);
  return {
    lane: projected,
    ...selectWork(projected, now, nextEntry(projected)),
  };
}

/** Give each dispatch candidate and its prepared followers a place in line.
 * @param {ReturnType<typeof previewDispatch>} dispatch - Projected dispatch
 * @param {Map<string,string>} leaders - In-line entry IDs and their batch leaders
 * @returns {Map<string,number>} Position by batch leader or standalone entry ID */
function queuePlaces({ lane, entry, waiting }, leaders) {
  /** @type {Map<string,Entry[]>} */
  const followers = new Map();
  for (const e of lane.entries) {
    if (e.stackedOn && leaders.get(e.id) === e.id) {
      const after = followers.get(e.stackedOn) ?? [];
      after.push(e);
      followers.set(e.stackedOn, after);
    }
  }
  /** @type {Map<string,number>} */
  const places = new Map();
  /** @param {Entry} e - Next entry or prepared follower */
  function add(e) {
    const leader = leaders.get(e.id);
    if (!leader || places.has(leader)) {
      return;
    }
    places.set(leader, places.size);
    for (const follower of followers.get(leader) ?? []) {
      add(follower);
    }
  }
  // When everyone yields, the worker polls the oldest missing report first.
  if (entry) {
    add(entry);
  }
  for (const e of dispatchOrder(lane, waiting)) {
    add(e);
  }
  // Paused lanes and held work still show where they wait.
  for (const e of lane.entries) {
    add(e);
  }
  return places;
}

/** @param {Lane} lane - Ordered queue
 * @param {number} now - Leader time
 * @param {ReturnType<typeof previewDispatch>} [dispatch] - Shared with the lane header
 * @returns {{ category: string; batchWith: string[]; status: string; queuedBehind: number; reason?: string; id: string; head: string; reviewedAt: number; review: string; priority: number; depends: string[]; state: string; base?: string; integration?: string; baseline?: string[]; checks?: string[]; candidate?: string; observedBase?: string; branch?: string; checkedHead?: string; checkedBase?: string; results?: string[]; author?: string; inFlight?: string; requester?: string; people?: string[]; approved?: string; approvedBase?: string; approvedHead?: string; actor?: string; decisionRef?: string; retries?: number; fix?: string; sourceBranch?: string; reviewedBase?: string; inspected?: string; settled?: string; rebases?: number; started?: number; transportRetries?: number; credentials?: number; retryAt?: number; attempt?: number; limit?: number; account?: string; alerted?: boolean | string; cause?: string; series?: string; supersededBy?: string; history?: string[]; direct?: boolean; stackedOn?: string; repair?: Repair; range?: { bases: string[]; base?: string; }; unverified?: string; netRange?: boolean; reworked?: boolean; deferred?: string; repairs?: string[]; batch?: Batch; leader?: string; solo?: boolean; unproven?: string; checksWait?: { candidate: string; since: number; }; gate?: Gate; comparedAt?: number; overlap?: Coverage; needsPerson?: boolean; failedAt?: number; leftAt?: number; finishedAt?: number; }[]}
 * Queue rows enriched with their display status and position.
 */
export function summary(lane, now, dispatch = previewDispatch(lane, now)) {
  const landed = new Set(
    lane.entries
      .filter(e => ['landed', 'landed-equivalent'].includes(e.state))
      .map(e => e.id)
  );
  /** @type {Map<string,string>} */
  const leaders = new Map();
  const rows = lane.entries.map(stored => {
    const leader = leaderOf(lane, stored);
    // Rebuilt approved work is stored as undecided for the pass before its push.
    const e =
      stored.state === 'needs decision' && leader.ready
        ? { ...stored, state: 'approved', ready: true }
        : stored;
    const category = group(e);
    const missing = e.depends.filter(id => !landed.has(id));
    if (
      ['Landing', 'Waiting'].includes(category) &&
      !missing.length &&
      e.state !== 'repairing' &&
      !isAside(e)
    ) {
      leaders.set(e.id, leader.id);
    }
    return { e, category, missing, together: leader.batch?.ids ?? [] };
  });
  const places = queuePlaces(dispatch, leaders);
  return rows.map(({ e, category, missing, together }) => {
    const status = describe(e, { category, missing, together, now, lane });
    const queuedBehind = places.get(leaders.get(e.id) ?? '') ?? 0;
    const visible = { ...e };
    delete visible.accepted;
    delete visible.plain;
    delete visible.pathKeys;
    delete visible.ancestorKeys;
    if (visible.repair) {
      visible.repair = { ...visible.repair };
      delete visible.repair.pairs;
      delete visible.repair.cheap;
    }
    return {
      ...visible,
      ...(e.reason && { reason: readable(e.reason) }),
      category,
      batchWith: together.filter(id => id !== e.id),
      status:
        position(e, queuedBehind, status) + mostly(e, category, lane.base),
      queuedBehind,
    };
  });
}

/** @param {Entry} e - Current entry
 * @param {{category:string,missing:string[],together:string[],now:number,lane:Lane}} context - Its place in the queue
 * @returns {string} Why it waits, or how far it got */
function describe(e, { category, missing, together, now, lane }) {
  if (
    category === 'Failed' ||
    e.checksWait?.missingAt !== undefined ||
    e.state === 'needs decision' ||
    (e.retryAt ?? 0) > now
  ) {
    return `Blocked · ${e.reason ? readable(e.reason) : e.state}`;
  }
  if (category === 'Landing') {
    return `In progress · ${progress(e, together)}`;
  }
  if (category !== 'Waiting') {
    return e.state === 'landed-equivalent' ? 'already landed' : '';
  }
  if (missing.length) {
    return `Blocked · after ${missing.join(', ')}`;
  }
  if (lane.paused) {
    return [pausedStatus, lane.pauseReason].filter(Boolean).join(': ');
  }
  return e.solo ? 'Next up · on its own' : 'Next up';
}

/** @param {Entry} e - Active entry
 * @param {string[]} batch - Members that land together
 * @returns {string}
 * A short status that includes a repair stage or batch position when relevant.
 */
function progress({ id, state, gate }, batch) {
  if (state === 'repairing') {
    return `${gate?.stage === 'reviewing' ? 'reviewing' : 'preparing'} a check repair`;
  }
  return batch.length > 1
    ? `${state} · batch ${batch.indexOf(id) + 1} of ${batch.length}`
    : state;
}

/** @param {Entry} e - Queue entry
 * @param {string} category - Its group
 * @param {string} base - Target branch
 * @returns {string} Suffix for open work the target holds in large part */
const mostly = ({ overlap }, category, base) =>
  overlap && category !== 'Retired'
    ? ` · Mostly on ${base}: ${overlap.contained} of ${overlap.files} files`
    : '';

/** @param {Entry} entry - Current job
 * @param {number} ahead - Earlier candidates
 * @param {string} status - Details for blocked and running jobs
 * @returns {string}
 * The row status with its queue position when there is work ahead.
 */
function position(entry, ahead, status) {
  if (entry.state === 'landing') {
    return `landing: ${entry.id}`;
  }
  if (!ahead || entry.checksWait?.missingAt !== undefined) {
    return status;
  }
  const detail =
    entry.retryAt || status.startsWith(pausedStatus) ? ` · ${status}` : '';
  return `queued behind ${ahead}${detail}`;
}
