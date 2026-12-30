/** @import { Entry as EntryType } from './types.d.ts' */
/** @import { Gate } from './gate-repair.mjs' */

import { conflict } from '#core/errors.mjs';

import { addApproval, unapprove } from './entry-approvals.mjs';

/** @import {z} from 'zod' */
/** @import {Entry} from './merge.mjs' */
/** @import { controls } from './control.mjs' */
/**
 * @param {Entry} entry - Stored landing outcome
 * @returns {boolean}
 * True when the entry's outcome must be checked before it can be changed.
 */
export function needsReconciliation(entry) {
  return ['unknown: verify', 'needs verification'].includes(entry.state);
}

/** @param {Entry} entry - Queue entry
 * @returns {boolean} Whether it has stepped aside to wait for a person */
export const isAside = ({ aside, state }) =>
  Boolean(aside) && state === 'needs decision';

/** Drop a check wait when it describes a different candidate.
 * @param {Entry} entry - Work with a new candidate or batch tip
 * @param {string|undefined} candidate - Commit now under test */
export function resetCheckWait(entry, candidate) {
  const wait = entry.checksWait;
  if (wait && wait.candidate !== candidate) {
    if (wait.missingAt !== undefined) {
      delete entry.reason;
    }
    delete entry.checksWait;
  }
}

/** @param {Entry[]} entries - Current queue */
export function assertIdle(entries) {
  if (entries.some(e => e.inFlight)) {
    throw conflict('Landing in progress');
  }
}

/** Check whether a new review can replace an entry without changing the queue.
 * @param {Entry[]} entries - Current queue
 * @param {string} id - Reviewed work
 * @param {string} review - Latest verdict
 * @param {string[]} [requested] - Explicit dependencies
 * @returns {{ previous: EntryType | undefined; depends: string[]; }}
 * The replaceable prior entry and the dependencies to carry forward.
 */
export function enrollmentOptions(entries, id, review, requested) {
  const previous = entries.find(e => e.id === id);
  if (previous && needsReconciliation(previous)) {
    throw conflict('Entry needs reconciliation');
  }
  if (
    previous &&
    (previous.review === review ||
      ['removed', 'landed', 'landed-equivalent', 'landing'].includes(
        previous.state
      ))
  ) {
    throw conflict('Already queued');
  }
  const depends = requested ?? previous?.depends ?? [];
  if (
    depends.some(
      d =>
        !entries.some(
          e =>
            e !== previous &&
            e.id === d &&
            !['removed', 'retired', 'superseded'].includes(e.state)
        )
    )
  ) {
    throw conflict('Queue dependencies first');
  }
  return { previous, depends };
}

/** @param {Entry[]} entries - In queue order
 * @param {z.infer<typeof controls>} input - Requested edit
 * @param {Parameters<typeof addApproval>[1]} caller - Whose right to approve was checked, the time and the passkey they used, and what it is bound to */
export function edit(entries, input, caller) {
  const { action, id } = input;
  const index = entries.findIndex(e => e.id === id);
  const entry = entries[index];
  if (
    !entry ||
    [
      'retired',
      'removed',
      'superseded',
      'landed',
      'landed-equivalent',
      'landing',
    ].includes(entry.state)
  ) {
    throw conflict('No editable entry');
  } else if (needsReconciliation(entry)) {
    throw conflict('Entry needs reconciliation');
  } else if (
    action === 'approve' &&
    entry.state === 'needs decision' &&
    input.expected &&
    input.expected === entry.base &&
    input.candidate &&
    input.candidate === entry.candidate
  ) {
    addApproval(entry, caller);
  } else if (action === 'remove') {
    entry.state = 'removed';
    delete entry.ready;
  } else if (action === 'retry' && entry.state === 'failed') {
    entries[index] = retryEntry(entry);
  } else {
    reorder(entries, index, input);
  }
}
/** @param {Entry[]} entries - In queue order
 * @param {number} index - Current position
 * @param {z.infer<typeof controls>} input - Requested move */
function reorder(entries, index, input) {
  const entry = entries[index];
  const { action } = input;
  if (entry.state === 'waiting' && action === 'priority') {
    entry.priority = input.priority ?? 0;
  } else if (entry.state === 'waiting' && ['up', 'down'].includes(action)) {
    const offset = action === 'up' ? -1 : 1;
    let i = index + offset;
    while (entries[i] && entries[i].state !== 'waiting') {
      i += offset;
    }
    if (entries[i]) {
      entry.priority = entries[i].priority;
      [entries[index], entries[i]] = [entries[i], entry];
    }
  } else {
    throw conflict('Action no longer available');
  }
}

/** An owner's retry grants a new repair budget. Repaired work stays marked, so
 * the policy for landing it still applies.
 * @param {Entry} entry - Failed attempt
 * @returns {{ gate: { of: string; chain: string[] | undefined; attempts: number; }; id: string; series: string | undefined; messageRetry?: boolean; history: string[] | undefined; fix: string | undefined; sourceBranch: string | undefined; alerted: string | boolean | undefined; reviewedBase: string | undefined; range: { bases: string[]; base?: string; } | undefined; netRange: boolean | undefined; reworked: boolean | undefined; mergeFix: Entry['mergeFix']; solo: boolean | undefined; account: string | undefined; author: string | undefined; requester: string | undefined; people: string[] | undefined; lifted: Record<string, number> | undefined; approvals: Entry['approvals']; reviewedAt: number; review: string; head: string; priority: number; depends: string[]; state: string; } | { gate: undefined; solo: undefined; id: string; series: string | undefined; messageRetry?: boolean; history: string[] | undefined; fix: string | undefined; sourceBranch: string | undefined; alerted: string | boolean | undefined; reviewedBase: string | undefined; range: { bases: string[]; base?: string; } | undefined; netRange: boolean | undefined; reworked: boolean | undefined; mergeFix: Entry['mergeFix']; account: string | undefined; author: string | undefined; requester: string | undefined; people: string[] | undefined; lifted: Record<string, number> | undefined; approvals: Entry['approvals']; reviewedAt: number; review: string; head: string; priority: number; depends: string[]; state: string; }}
 * A waiting entry retaining the repair lineage while resetting its budget.
 */
function retryEntry(entry) {
  const { gate } = entry;
  const next = waitingEntry(entry);
  unapprove(next);
  return gate?.of
    ? { ...next, gate: { of: gate.of, chain: gate.chain, attempts: 0 } }
    : { ...next, gate: undefined, solo: undefined };
}

/** Start over without charging or forgiving any retry.
 * @param {Entry} entry - Work whose predecessor changed
 * @returns {{ rebases: number | undefined; retries: number | undefined; credentials: number | undefined; transportRetries: number | undefined; repairSpent: number | undefined; id: string; series: string | undefined; messageRetry?: boolean; history: string[] | undefined; fix: string | undefined; sourceBranch: string | undefined; alerted: string | boolean | undefined; reviewedBase: string | undefined; range: { bases: string[]; base?: string; } | undefined; netRange: boolean | undefined; reworked: boolean | undefined; mergeFix: Entry['mergeFix']; solo: boolean | undefined; gate: Gate | undefined; account: string | undefined; author: string | undefined; requester: string | undefined; people: string[] | undefined; lifted: Record<string, number> | undefined; approvals: Entry['approvals']; reviewedAt: number; review: string; head: string; priority: number; depends: string[]; state: string; }}
 * A fresh waiting entry with the existing attempt counters retained.
 */
export function resetEntry(entry) {
  const { rebases, retries, credentials, transportRetries } = entry;
  return {
    ...waitingEntry(entry),
    rebases,
    retries,
    credentials,
    transportRetries,
    repairSpent: entry.repairSpent,
  };
}

/** Drop prior checks and decisions while retaining dependency edges.
 * @param {Entry} entry - Previous attempt
 * @returns {{ id: string; series: string | undefined; messageRetry?: boolean; history: string[] | undefined; fix: string | undefined; sourceBranch: string | undefined; alerted: string | boolean | undefined; reviewedBase: string | undefined; range: { bases: string[]; base?: string; } | undefined; netRange: boolean | undefined; reworked: boolean | undefined; mergeFix: Entry['mergeFix']; solo: boolean | undefined; gate: Gate | undefined; account: string | undefined; author: string | undefined; requester: string | undefined; people: string[] | undefined; lifted: Record<string, number> | undefined; approvals: Entry['approvals']; reviewedAt: number; review: string; head: string; priority: number; depends: string[]; state: string; }}
 * A waiting entry retaining review provenance and dependency metadata.
 */
export function waitingEntry(entry) {
  return {
    id: entry.id,
    messageRetry: entry.messageRetry,
    series: entry.series,
    history: entry.history,
    fix: entry.fix,
    sourceBranch: entry.sourceBranch,
    alerted: entry.alerted,
    reviewedBase: entry.reviewedBase,
    range: entry.range,
    netRange: entry.netRange,
    reworked: entry.reworked,
    mergeFix: entry.mergeFix,
    solo: entry.solo,
    gate: entry.gate,
    account: entry.account,
    author: entry.author,
    requester: entry.requester,
    people: entry.people,
    lifted: entry.lifted,
    // Which of them still count is worked out from what gets built next. Once
    // an agent wrote part of a build, none given before outlives it.
    approvals: entry.repair ? undefined : entry.approvals,
    reviewedAt: entry.reviewedAt,
    review: entry.review,
    head: entry.head,
    priority: entry.priority,
    depends: entry.depends,
    state: 'waiting',
  };
}

/**
 * @param {Entry} e - Waiting work
 * @returns {boolean}
 * True when a prior attempt is recorded and the rebase allowance remains.
 */
const retried = e => Boolean(e.attempt) && (e.rebases ?? 0) < 2;

/** Preserve a retried entry's place ahead of new work, unless the target
 * moved under it repeatedly and it already yielded that place.
 * @param {Entry[]} entries - Queue in arrival order */
export function sortEntries(entries) {
  entries.sort((a, b) => {
    if (a.state === 'waiting' && b.state === 'waiting') {
      return Number(retried(b)) - Number(retried(a)) || b.priority - a.priority;
    }
    return Number(a.state === 'waiting') - Number(b.state === 'waiting');
  });
}
