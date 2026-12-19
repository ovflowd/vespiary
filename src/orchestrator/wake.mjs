import { MAX_LISTED, NUDGES_BEFORE_RESTART } from './constants.mjs';
import { hasPendingWork, nudgeText, validDecision } from './messages.mjs';

/** @import { GuardAction, GuardSettings, GuardState, PaneObservation, PendingWork } from './types.d.ts' */
/** @import { TmuxDriver } from './tmux-driver.mjs' */

const RESPONSE_MS = 5 * 60_000;

/**
 * Reopening the same request starts a new wait.
 *
 * @param {{id:string, revision?:number}} item - An open request
 * @returns {string} Its key for the guard
 */
export const requestKey = item => `request:${item.id}:${item.revision ?? 0}`;

/** @param {PendingWork} pending - Work in a snapshot or batch */
const workKeys = pending => [
  ...pending.requests.map(requestKey),
  ...pending.jobs.map(item => `job:${item.id}`),
  ...pending.approvals.map(item => `approval:${item.ref}`),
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

/**
 * Records why work cannot wake this session.
 *
 * @param {GuardState} state - The new snapshot
 * @param {PaneObservation} observation - What the session shows
 * @param {PendingWork} allPending - Everything waiting
 * @param {PendingWork} pending - Work below the job nudge cap
 * @returns {void}
 */
export const checkBlockers = (state, observation, allPending, pending) => {
  state.wakeReason = null;
  if (hasPendingWork(allPending)) {
    if (observation.screen) {
      state.wakeReason = observation.screen;
    } else if (observation.busy) {
      state.wakeReason = 'agent busy';
    } else if (observation.dialog || observation.prompt) {
      state.wakeReason = 'dialog open';
    } else if (!hasPendingWork(pending)) {
      state.wakeReason = 'job nudge limit';
    }
  }
  if (observation.screen || !observation.alive) {
    state.waitingSince = {};
  }
};

/**
 * Distinguishes fresh work from reminders across guard passes and restarts.
 *
 * @param {GuardState} state - The new snapshot
 * @param {PaneObservation} observation - What the session shows
 * @param {PendingWork} pending - Work below the job nudge cap
 * @param {number} now - Current time
 * @returns {{fresh:boolean, waitMs:number}} Work and oldest idle wait
 */
export const trackWaiting = (state, observation, pending, now) => {
  // A ready prompt can redraw its footer without the agent doing any work.
  // Time each item independently so a new arrival never inherits an old wait.
  const keys = workKeys(pending);
  if (keys.length) {
    state.heartbeatsInRow = 0;
  } else {
    state.awaitingSince = null;
    state.nudgesInRow = 0;
  }
  const live = new Set(keys);
  state.deliveredAt = Object.fromEntries(
    Object.entries(state.deliveredAt).filter(([key]) => live.has(key))
  );
  const fresh =
    Boolean(observation.ready) &&
    keys.some(key => state.deliveredAt[key] === undefined);
  state.waitingSince =
    observation.busy || observation.activity
      ? {}
      : Object.fromEntries(
          keys.map(key => [key, state.waitingSince[key] ?? now])
        );
  state.recoveredKeys = state.recoveredKeys.filter(key => live.has(key));
  const waits = Object.entries(state.waitingSince)
    .filter(([key]) => !state.recoveredKeys.includes(key))
    .map(([, since]) => since);
  const waitMs = now - Math.min(now, ...waits);
  return { fresh, waitMs };
};

/**
 * A stuck input cannot count toward an ignored-response restart. Rebuild
 * the wake from current work so resolved requests are never replayed.
 * @param {GuardState} state - Guard snapshot
 * @param {PendingWork} pending - Work below the job cap
 * @param {string} recover - Fingerprint of the live automatic input
 * @param {number} now - Observation time
 * @returns {GuardAction[]} One recovery, then one alert if still stuck
 */
export const watchSubmission = (state, pending, recover, now) => {
  const episode = {
    ...(state.submission ?? { since: now, attempted: false, alerted: false }),
  };
  state.submission = episode;
  state.wakeReason = 'nudge pending submit';
  state.awaitingSince = null;
  state.nudgesInRow = 0;
  /** @type {GuardAction[]} */
  const actions = [];
  if (now - episode.since >= 60_000) {
    if (!episode.attempted && hasPendingWork(pending)) {
      const batch = planBatch(state, pending, now, 0);
      if (batch?.type === 'nudge') {
        actions.push({ ...batch, recover });
        episode.attempted = true;
      }
    } else if (!episode.alerted) {
      episode.alerted = true;
      actions.push({
        type: 'alert',
        kind: 'orchestrator.nudge_pending',
        level: 'warn',
        text: 'The orchestrator has a nudge pending submit. Attach to check its input (vespiary orchestrator attach).',
      });
    }
  }
  return actions;
};

/**
 * A prompt can become unsafe between observation and Enter. An uncertain
 * wake consumes cooldown only, preserving job allowance and approvals.
 *
 * @param {TmuxDriver} driver - The active session
 * @param {Extract<GuardAction, {type:'heartbeat'|'nudge'}>} action - Planned wake
 * @param {GuardState} previous - State before the guard scheduled the wake
 * @returns {Promise<void>}
 */
export const sendWake = async (driver, action, previous) => {
  const { runtime } = driver;
  const planned = runtime.guard;
  /** @type {'sent'|'deferred'|'uncertain'} */
  let delivery = 'deferred';
  try {
    delivery = await driver.typeLine(
      action.text,
      action.type === 'nudge' ? action.recover : undefined
    );
  } finally {
    if (delivery !== 'sent') {
      const cooldown = delivery === 'uncertain' ? planned : previous;
      const reason =
        delivery === 'uncertain'
          ? 'delivery uncertain'
          : 'could not send to pane';
      runtime.guard = {
        ...previous,
        submission: planned.submission,
        nudgesInRow: 0,
        awaitingSince: null,
        lastActivityAt: runtime.clock.now(),
        waitingSince: planned.waitingSince,
        alerts: planned.alerts,
        // Rate-limit possible duplicates without arming an ignored response.
        deliveredAt: cooldown.deliveredAt,
        lastBatchAt: cooldown.lastBatchAt,
        lastHeartbeatAt: cooldown.lastHeartbeatAt,
        wakeReason: planned.submission ? 'nudge pending submit' : reason,
      };
    }
  }
  if (delivery !== 'sent') {
    return;
  }
  if (action.type === 'nudge') {
    if (action.recover) {
      runtime.guard.submission = null;
      runtime.guard.wakeReason = null;
      const recovered = Object.keys(runtime.guard.waitingSince).filter(
        key => runtime.guard.deliveredAt[key] === runtime.guard.lastBatchAt
      );
      runtime.guard.recoveredKeys = [
        ...new Set([...runtime.guard.recoveredKeys, ...recovered]),
      ];

      runtime.guard.lastActivityAt = runtime.clock.now();
    }
    // Measure the final response interval from confirmation, after both captures.
    runtime.guard.lastNudgeAt = runtime.clock.now();
    for (const ref of action.approvalRefs) {
      runtime.decidedApprovals.delete(ref);
    }
  }
  await runtime.logNudge({
    reason: action.type === 'nudge' ? 'work' : 'heartbeat',
    jobIds: action.type === 'nudge' ? action.jobIds : [],
  });
};

/**
 * @param {GuardState} state - Guard snapshot
 * @param {number} now - Current time
 * @param {number} idleMs - Time since activity
 * @param {GuardSettings} settings - Restart thresholds
 * @returns {GuardAction|null} Restart after two unanswered response windows
 */
export const ignoredRestart = (state, now, idleMs, settings) => {
  // A burst shares one response window. Only a later reminder can arm another.
  if (
    state.awaitingSince !== null &&
    now - state.awaitingSince >= RESPONSE_MS &&
    idleMs >= RESPONSE_MS
  ) {
    state.nudgesInRow += 1;
    state.awaitingSince = null;
  }
  const restartDue =
    state.nudgesInRow >= NUDGES_BEFORE_RESTART &&
    now - state.lastNudgeAt >= RESPONSE_MS &&
    idleMs >= Math.max(RESPONSE_MS, settings.restartAfterIdleSec * 1000) &&
    now - state.lastRestartAt >= settings.restartMinIntervalSec * 1000;
  if (restartDue) {
    const reason = `idle ${Math.round(idleMs / 60_000)} min after ${state.nudgesInRow} nudges`;
    state.lastRestartAt = now;
    state.nudgesInRow = 0;
    state.awaitingSince = null;

    return { type: 'restart', reason };
  }

  return null;
};
