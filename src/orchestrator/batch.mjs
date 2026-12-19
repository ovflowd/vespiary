import { MAX_LISTED, NUDGES_BEFORE_RESTART } from './constants.mjs';
import { hasPendingWork, nudgeText, validDecision } from './messages.mjs';

/** @import { GuardState, GuardAction, PendingWork } from './types.d.ts' */
export const RESPONSE_MS = 5 * 60_000;
/**
 * Reopening the same request starts a new wait.
 *
 * @param {{id:string, revision?:number}} item - An open request
 * @returns {string} Its key for the guard
 */
export const requestKey = item => `request:${item.id}:${item.revision ?? 0}`;

/**
 * @param {PendingWork} pending - Work in a snapshot or batch
 * @param {number} [max] - Entries listed in each category
 */
export const workKeys = (pending, max = Infinity) => [
  ...pending.requests.slice(0, max).map(requestKey),
  ...pending.jobs.slice(0, max).map(item => `job:${item.id}`),
  ...pending.approvals.slice(0, max).map(item => `approval:${item.ref}`),
];

/**
 * @param {GuardState} state - Guard snapshot
 * @param {PendingWork} pending - Work below the job cap
 * @param {number} now - Delivery time
 * @param {number} cooldown - Minimum interval between reminders in ms
 * @returns {GuardAction|null} Only items actually named in this prompt
 */
export const planBatch = (state, pending, now, cooldown) => {
  // Short reminder cooldowns must leave room for a full response interval.
  const waitingForResponse =
    state.nudgesInRow >= NUDGES_BEFORE_RESTART &&
    now - state.lastNudgeAt < RESPONSE_MS;
  /** @param {string} key - Item key */
  const due = key =>
    state.deliveredAt[key] === undefined ||
    (!waitingForResponse && now - state.deliveredAt[key] >= cooldown);
  const batch = {
    requests: pending.requests
      .filter(item => due(requestKey(item)))
      .slice(0, MAX_LISTED),
    jobs: pending.jobs
      .filter(item => due(`job:${item.id}`))
      .slice(0, MAX_LISTED),
    approvals: pending.approvals
      .filter(item => validDecision(item) && due(`approval:${item.ref}`))
      .slice(0, MAX_LISTED),
  };
  if (!hasPendingWork(batch)) {
    state.wakeReason = 'nudge cooldown';
    return null;
  }

  const keys = workKeys(batch);
  const reminder = keys.some(key => state.deliveredAt[key] !== undefined);
  // New arrivals cannot advance a reminder's response deadline.
  if (reminder || state.nudgesInRow === 0) {
    state.awaitingSince ??= now;
  }
  state.lastBatchAt = now;
  state.lastNudgeAt = now;
  for (const { id } of batch.jobs) {
    state.jobNudges[id] = (state.jobNudges[id] ?? 0) + 1;
  }
  for (const key of keys) {
    state.deliveredAt[key] = now;
  }
  return {
    type: 'nudge',
    text: nudgeText(batch),
    jobIds: batch.jobs.map(job => job.id),
    approvalRefs: batch.approvals.map(item => item.ref),
  };
};
