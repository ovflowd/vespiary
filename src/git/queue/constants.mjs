/** Identity recorded on jobs and decisions initiated by the queue. */
export const MERGE_QUEUE_ACTOR = Object.freeze({ by: 'merge-queue' });
export const QUEUE_NAMESPACE = 'merge.queue';
/** Why the queue itself cancels a repair worker or its reviewer. */
export const NO_SLOT = 'No slot in time for a merge queue worker';
/** Maximum raw commit size read when planning a byte-for-byte copy. */
export const CANDIDATE_COMMIT_MAX_BYTES = 1024 * 1024;

/** Reasoning models report their thinking as output, so this leaves room. */
export const REPAIR_MAX_OUTPUT_TOKENS = 32000;

export const REPAIR_BASE_RULE = [
  'Each hunk includes the base both sides started from. Lines in incoming',
  'that base also has are not part of the approved change. If main lacks',
  'them, leave them out.',
].join(' ');
export const REPAIR_REVIEW_RULE = [
  'The comparison holds patches of every file that had a conflict or',
  'differs from the approved change. Approved is what the first review',
  'saw, target is what the target branch changed since then and actual is',
  'what would land. Every other file lands exactly as approved. Approve',
  'only if actual does what was approved, undoes nothing of the target',
  'and adds nothing else. Later changes of the target always stay, so an',
  'approved line may be missing if the target replaced or removed it.',
].join(' ');

/** Who may look at a queue and change it at all. */
export const OPERATORS = /** @type {const} */ (['steer', 'operate', 'manage']);

/** Who approves where the orchestrator may. It is no person and holds no
 * grant: the queue works its approval out again each time. */
export const ORCHESTRATOR = 'orchestrator';
