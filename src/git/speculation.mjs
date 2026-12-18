import { nextEntry } from './merge.mjs';
/** @import {Lane} from './merge.mjs' */

/** Only speculate on a complete chain of pushed candidates. A lost ancestor
 * invalidates every descendant's checks and approvals.
 * @param {Lane} lane - Working copy */
export function invalidate(lane) {
  const valid = new Set();
  for (const e of lane.entries) {
    if (
      e.predecessor &&
      !valid.has(e.base) &&
      !['landed', 'failed', 'removed'].includes(e.state)
    ) {
      const { id, head, reviewedAt, review, priority, depends } = e;
      lane.entries[lane.entries.indexOf(e)] = {
        id,
        head,
        reviewedAt,
        review,
        priority,
        depends,
        state: 'waiting',
      };
      continue;
    }
    if (e.candidate && !['removed', 'failed'].includes(e.state)) {
      valid.add(e.candidate);
    }
  }
}
/** @param {Lane} lane - Working copy
 * @param {number} size - Upper bound including the front entry */
export function speculate(lane, size) {
  const active = lane.entries.filter(e =>
    ['checking', 'rebasing', 'needs decision', 'landing'].includes(e.state)
  );
  const running = active
    .slice(1)
    .find(e => e.state === 'rebasing' || e.state === 'checking');
  if (running) {
    return running;
  }
  const last = active.at(-1);
  if (active.length >= size || !last?.candidate) {
    return;
  }
  const next = nextEntry({
    ...lane,
    entries: lane.entries.filter(e => !active.includes(e)),
  });
  if (next) {
    next.predecessor = last.id;
    next.base = last.candidate;
  }
  return next;
}
