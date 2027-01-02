import { conflict } from '#core/errors.mjs';

import { resetCheckWait, resetEntry } from './edit-entry.mjs';
import { unapprove } from './entry-approvals.mjs';

/** @import { Entry, Lane } from './types.d.ts' */
/** Every member keeps its own candidate, built on the one before it, so the
 * last candidate contains the whole batch and each prefix can land alone.
 * @typedef {object} Batch
 * @property {string[]} ids - Members in landing order, starting with the leader
 * @property {number} opened - When the leader started to wait for others
 * @property {string[]} [skipped] - Work that could not join, at most one batch size
 * @property {boolean} [sealed] - Nothing else can join
 * @property {number} [probe] - Members in the prefix under test
 * @property {number} [good] - Longest prefix that passed
 * @property {number} [bad] - Shortest prefix that failed
 * @property {string[]} [goodChecks] - Check jobs of the longest passing prefix
 * @property {string} [reason] - Why the shortest prefix failed
 * @property {{base:string,head:string}} [passed] - Commits the checks covered
 */

const complete = new Set(['landed', 'landed-equivalent']);
const active = new Set([
  'rebasing',
  'checking',
  'needs decision',
  'approved',
  'landing',
]);
const unsettled = new Set([...active, 'waiting']);

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Waiting work
 * @returns {boolean} Whether everything it depends on landed */
const unblocked = (lane, e) =>
  e.depends.every(id =>
    lane.entries.some(d => d.id === id && complete.has(d.state))
  );

/** Repaired work and work returned by an earlier batch run on their own.
 * @param {Entry} e - Queue entry
 * @returns {boolean}
 * True only for an independent entry eligible for a shared candidate.
 */
const shareable = e =>
  !e.solo && !e.repair && !e.gate && !e.stackedOn && !e.leader;

/** Keep queue order unless a known overlap can be avoided at the same priority.
 * @param {Entry[]} candidates - Followers in queue order
 * @param {(e:Entry)=>boolean} eligible - Can follow now
 * @param {Entry[]} units - Entries already in the train or batch
 * @returns {Entry|undefined} Next follower */
export function follower(candidates, eligible, units) {
  const first = candidates.find(eligible);
  if (
    !first?.pathKeys?.length ||
    !first.ancestorKeys ||
    first.attempt ||
    !units.length ||
    units.some(item => item.pathKeys?.length && !item.ancestorKeys)
  ) {
    return first;
  }
  const touched = new Set(units.flatMap(item => item.pathKeys ?? []));
  const ancestors = new Set(units.flatMap(item => item.ancestorKeys ?? []));
  return (
    candidates.find(
      item =>
        item.priority === first.priority &&
        item.pathKeys?.length &&
        item.ancestorKeys &&
        eligible(item) &&
        !item.pathKeys.some(key => touched.has(key) || ancestors.has(key)) &&
        !item.ancestorKeys.some(key => touched.has(key))
    ) ?? first
  );
}

/** @param {Lane} lane - Current queue
 * @param {(e:Entry)=>boolean} [accept] - Further conditions
 * @param {Entry[]} [units] - Members so far
 * @returns {Entry|undefined} Work that can join a batch */
export const candidateFor = (lane, accept = () => true, units = []) =>
  follower(
    lane.entries,
    e =>
      e.state === 'waiting' &&
      shareable(e) &&
      !e.unverified &&
      unblocked(lane, e) &&
      accept(e),
    units
  );

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Prepared entry at the front
 * @param {{batchSize:number,batchWaitSeconds:number}} policy - Batch limits
 * @returns {boolean}
 * True when policy permits collecting at least one companion entry.
 */
export const opensBatch = (lane, e, { batchSize, batchWaitSeconds }) =>
  batchSize > 1 &&
  shareable(e) &&
  (batchWaitSeconds > 0 || Boolean(candidateFor(lane)));

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Any member
 * @returns {Entry} Member that carries the batch */
export const leaderOf = (lane, e) =>
  lane.entries.find(row => row.id === e.leader) ?? e;

/** The entries one push lands, in order. Work outside a batch lands alone.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader
 * @returns {Entry[]} Entries ordered as their commits appear in the candidate.
 */
export function landingUnits(lane, e) {
  if (!e.batch) {
    return [e];
  }
  return e.batch.ids.map((id, index) => {
    const item = lane.entries.find(row => row.id === id);
    if (!item || (index && item.leader !== e.id)) {
      throw conflict('Batch membership changed');
    }
    return item;
  });
}

/** Checks cover the last candidate of a batch, not each commit below it.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader
 * @returns {Entry} The commit that the checks tested and the push names */
export function landingTip(lane, e) {
  return /** @type {Entry} */ (landingUnits(lane, e).at(-1));
}

/** What one push adds to the target. A batch lands as a whole, so its members
 * share the range that ends at its last candidate.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader, member or single entry
 * @returns {{base?:string,head?:string}} Target commit and the one that replaces it, if the batch still has its last member */
export function landingRange(lane, e) {
  const leader = leaderOf(lane, e);
  const last = leader.batch?.ids.at(-1) ?? leader.id;
  const tip =
    last === leader.id
      ? leader
      : lane.entries.find(row => row.id === last && row.leader === leader.id);

  return { base: leader.base, head: tip?.candidate };
}

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Leader or member
 * @returns {string[]} What a decision about this entry depends on beyond itself */
export function batchBinding(lane, e) {
  const { batch } = leaderOf(lane, e);

  return batch
    ? [batch.passed?.base ?? '', batch.passed?.head ?? '', ...batch.ids]
    : [];
}

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {string} What else the same push would land */
export const batchNotice = (lane, entry) => {
  const { batch } = leaderOf(lane, entry);

  return batch && batch.ids.length > 1
    ? ` It lands together with ${batch.ids.filter(id => id !== entry.id).join(', ')} if each of them is approved, and without whatever still waits if not. The checks ran on \`${batch.passed?.head}\`, which contains all of them.`
    : '';
};

/** @param {Lane} lane - Current queue
 * @param {Entry} e - Member
 * @param {Partial<Entry>} [note] - Reason and restrictions for the next attempt */
const release = (lane, e, note) => {
  const at = lane.entries.indexOf(e);
  if (at >= 0) {
    lane.entries[at] = { ...resetEntry(e), ...note };
  }
};

/** Returned work must not delay the entries that were innocent.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Member at fault
 * @param {string} reason - Failure it caused */
const returnMember = (lane, e, reason) => {
  const next = {
    ...resetEntry(e),
    solo: true,
    reason: `Returned from a batch. ${reason}`,
  };
  next.history = [...(e.history ?? []), next.reason].slice(-20);
  lane.entries.splice(lane.entries.indexOf(e), 1);
  lane.entries.push(next);
};

/** Keep the first members. The rest start over, except for a member at fault,
 * which has to prove itself alone.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader
 * @param {number} size - Members to keep
 * @param {{id:string,reason:string}} [fault] - Member that broke the batch */
export function truncate(lane, e, size, fault) {
  const { batch } = e;
  if (!batch) {
    return;
  }
  const units = landingUnits(lane, e);
  for (const item of units.slice(Math.max(1, size))) {
    if (item.id === fault?.id) {
      returnMember(lane, item, fault.reason);
    } else {
      release(lane, item);
    }
  }
  batch.ids = batch.ids.slice(0, Math.max(1, size));
}

/** Give every member another attempt after a failure outside the checks. If
 * the member at fault is unknown, each one runs alone and fails by itself.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader
 * @param {string} reason - Failure
 * @param {string} [fault] - Member it belongs to */
export function dissolve(lane, e, reason, fault) {
  for (const item of landingUnits(lane, e)) {
    if (!fault || item.id === fault) {
      returnMember(lane, item, reason);
    } else {
      release(lane, item);
    }
  }
}

/** The cause lies outside the batch, so none of its members would do better
 * alone. Each keeps the evidence for the person who has to look.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader
 * @param {string} reason - What that person has to do */
export function failAll(lane, e, reason) {
  const { checks, results, baseline } = e;
  for (const item of landingUnits(lane, e)) {
    Object.assign(item, {
      state: 'failed',
      reason,
      checks,
      results,
      baseline,
      needsPerson: true,
    });
    delete item.batch;
    delete item.leader;
    delete item.stackedOn;
    unapprove(item);
  }
}

/** Start every member over without blaming any of them.
 * @param {Lane} lane - Current queue
 * @param {Entry} e - Leader */
export function releaseAll(lane, e) {
  for (const item of landingUnits(lane, e)) {
    release(lane, item);
  }
}

/** @param {Entry|undefined} item - Listed member
 * @param {Entry} e - Leader
 * @param {Entry|undefined} previous - Member below it
 * @returns {boolean}
 * True when the entry follows the expected predecessor and base.
 */
const linked = (item, e, previous) => {
  if (!item || !active.has(item.state)) {
    return false;
  }
  return previous
    ? item.leader === e.id &&
        item.stackedOn === previous.id &&
        Boolean(previous.candidate) &&
        item.base === previous.candidate
    : item === e;
};

const ended = new Set([
  'failed',
  'removed',
  'retired',
  'superseded',
  'landed-equivalent',
]);

/** Results and decisions cover one exact set of commits. If a member left or
 * changed, keep the members below it and test them again.
 * @param {Lane} lane - Current queue */
export function settleBatches(lane) {
  const byId = new Map(lane.entries.map(e => [e.id, e]));
  /** @type {Set<Entry>} */
  const kept = new Set();
  for (const e of lane.entries) {
    const { batch } = e;
    if (!batch || !active.has(e.state)) {
      continue;
    }
    /** @type {Entry[]} */
    const units = [];
    for (const id of batch.ids) {
      const item = byId.get(id);
      if (!item || !linked(item, e, units.at(-1))) {
        break;
      }
      units.push(item);
    }
    if (units.length < batch.ids.length) {
      e.batch = {
        ids: units.map(item => item.id),
        opened: batch.opened,
        sealed: batch.sealed,
      };
      const tip = units.at(-1);
      for (const item of units) {
        undecide(item, tip);
      }
    }
    for (const item of units) {
      kept.add(item);
    }
  }
  for (const e of lane.entries) {
    if (ended.has(e.state)) {
      delete e.batch;
      delete e.leader;
    } else if (e.leader && unsettled.has(e.state) && !kept.has(e)) {
      release(lane, e);
    }
  }
}

/** @param {Entry} e - Member whose tested commit changed
 * @param {Entry|undefined} tip - New last member of the batch */
function undecide(e, tip) {
  if (e.state !== 'rebasing') {
    e.state = 'checking';
  }
  e.checks = [];
  delete e.actor;
  unapprove(e);
  delete e.aside;
  delete e.ready;
  delete e.decisionRef;
  // The batch gets another tip, which has checks of its own.
  resetCheckWait(e, tip?.candidate);
  delete e.unproven;
  delete e.checkedHead;
  delete e.checkedBase;
}
