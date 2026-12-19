import { conflict } from '#core/errors.mjs';
/** @import {z} from 'zod' */
/** @import {Entry,controls} from './merge.mjs' */
/** @param {Entry} entry - Stored landing outcome */
export function needsReconciliation(entry) {
  return ['unknown: verify', 'needs verification'].includes(entry.state);
}

/** @param {Entry[]} entries - In queue order
 * @param {z.infer<typeof controls>} input - Requested edit
 * @param {string} actor - Caller */
export function edit(entries, input, actor) {
  const { action, id } = input;
  const index = entries.findIndex(e => e.id === id);
  const entry = entries[index];
  if (!entry || ['landed', 'landing'].includes(entry.state)) {
    throw conflict('No editable entry');
  } else if (needsReconciliation(entry)) {
    throw conflict('Entry needs reconciliation');
  } else if (
    action === 'approve' &&
    entry.state === 'needs decision' &&
    entry.author !== actor &&
    entry.requester !== actor &&
    input.expected &&
    input.expected === entry.base &&
    input.candidate &&
    input.candidate === entry.candidate
  ) {
    entry.state = 'approved';
    entry.approved = actor;
    entry.approvedBase = input.expected;
    entry.approvedHead = input.candidate;
  } else if (action === 'remove') {
    entry.state = 'removed';
  } else if (action === 'retry' && entry.state === 'failed') {
    entries[index] = waitingEntry(entry);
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

/** Drop prior checks and decisions while retaining dependency edges.
 * @param {Entry} entry - Previous attempt */
export function waitingEntry(entry) {
  return {
    id: entry.id,
    author: entry.author,
    requester: entry.requester,
    reviewedAt: entry.reviewedAt,
    review: entry.review,
    head: entry.head,
    priority: entry.priority,
    depends: entry.depends,
    state: 'waiting',
  };
}
