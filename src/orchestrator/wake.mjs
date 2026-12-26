import { MAX_LISTED, NUDGES_BEFORE_RESTART } from './constants.mjs';
import { recordAnswers } from './decisions.mjs';
import {
  hasPendingWork,
  HEARTBEAT_TEXT,
  nudgeText,
  validDecision,
  workForTimeouts,
} from './messages.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */

/**
 * @import {
 *   DoctorState,
 *   GuardAction,
 *   GuardResult,
 *   GuardSettings,
 *   GuardState,
 *   PaneObservation,
 *   PendingWork,
 * } from './types.d.ts'
 */
/** @import { TmuxDriver } from './tmux/driver.mjs' */

const RESPONSE_MS = 5 * 60_000;

/**
 * Reopening the same request starts a new wait.
 *
 * @param {{id:string, revision?:number}} item - An open request
 * @returns {string} Its key for the guard
 */
export const requestKey = item => `request:${item.id}:${item.revision ?? 0}`;

/**
 * Only a verified echo can be cleared after its request expires.
 * @param {GuardState} guard - Current session
 */
export const retireInput = guard => {
  const owned = guard.outstanding;
  if (owned?.provisional) {
    delete guard.outstanding;
  } else if (owned) {
    owned.obsolete = true;
  }
};

/**
 * @param {DoctorState} doctor - May predate explicit membership
 * @returns {string[]}
 * Keys for work already waiting when the doctor episode began.
 */
export const doctorParticipants = doctor =>
  doctor.episodeKeys ??
  Object.keys(doctor.waiting).filter(
    key => doctor.waiting[key] <= doctor.since
  );

/**
 * @param {PendingWork} pending - Work in a snapshot or batch
 * @returns {string[]} Delivery keys for requests, jobs and terminal decisions.
 */
export const workKeys = pending => [
  ...pending.requests.map(requestKey),
  ...pending.jobs.map(item => `job:${item.id}`),
  ...pending.approvals
    .filter(validDecision)
    .map(item => `approval:${item.ref}`),
];

/**
 * @param {GuardState} state - Guard snapshot
 * @param {PendingWork} pending - Work below the job cap
 * @param {number} now - Delivery time
 * @param {object} options - Reminder policy
 * @param {number} options.cooldown - Minimum interval between reminders in ms
 * @param {Set<string>} [options.excluded] - Exhausted doctor work
 * @returns {GuardAction|null} Only items actually named in this prompt
 */
export const planBatch = (state, pending, now, { cooldown, excluded }) => {
  // Short reminder cooldowns must leave room for a full response interval.
  const waitingForResponse =
    state.nudgesInRow >= NUDGES_BEFORE_RESTART &&
    now - state.lastNudgeAt < RESPONSE_MS;
  /**
   * @param {string} key - Item key
   * @returns {boolean}
   * Whether the work is eligible after exclusions and cooldown.
   */
  const due = key =>
    !excluded?.has(key) &&
    (state.deliveredAt[key] === undefined ||
      (!waitingForResponse && now - state.deliveredAt[key] >= cooldown));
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
    text: nudgeText({ ...batch, requests: pending.requests }),
    requests: pending.requests,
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
  const live = new Set(workKeys(allPending));
  state.recoveredKeys = state.recoveredKeys.filter(key => live.has(key));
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
          workKeys(workForTimeouts(pending, state)).map(key => [
            key,
            state.waitingSince[key] ?? now,
          ])
        );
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
 * @param {string} recover - Exact live automatic input, empty if discarded
 * @param {number} now - Observation time
 * @param {() => GuardAction|null} [plan] - Rebuild a due wake from current work
 * @returns {GuardAction[]} One recovery, then one alert if still stuck
 */
export const watchSubmission = (state, recover, now, plan) => {
  const episode = {
    ...(state.submission ?? {
      since: now,
      attempted: false,
      alerted: false,
      messageKey: state.outstanding?.messageKey,
    }),
  };
  state.submission = episode;
  state.wakeReason = 'nudge pending submit';
  state.awaitingSince = null;
  state.nudgesInRow = 0;
  /** @type {GuardAction[]} */
  const actions = [];
  if (now - episode.since >= 60_000) {
    if (!episode.attempted && episode.messageKey) {
      actions.push({ type: 'queued', messageKey: episode.messageKey, recover });
      episode.attempted = true;
    } else if (!episode.attempted && plan) {
      const batch = plan();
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
 * Publish observations while the wake is in flight. Its proposed receipts
 * stay private until the provider accepts the input.
 * @param {GuardState} previous - Before planning
 * @param {GuardResult} result - Guard pass with provisional delivery
 * @returns {GuardState} State safe to expose and persist
 */
export const beforeDelivery = (previous, { state, actions }) => {
  if (
    !actions.some(
      action => action.type === 'nudge' || action.type === 'heartbeat'
    )
  ) {
    return state;
  }
  return {
    ...previous,
    alerts: state.alerts,
    waitingSince: state.waitingSince,
    recoveredKeys: state.recoveredKeys,
    submission: state.submission,
    wakeReason: state.wakeReason,
    usageLimit: state.usageLimit,
  };
};

/**
 * Count a usage probe when the provider can receive it.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {number | undefined} reset - Planned reset, if this wake is a probe
 * @returns {(() => void) | undefined} Submission callback for either driver
 */
export const usageProbe = (runtime, reset) => {
  if (reset === undefined) {
    return undefined;
  }
  return () => {
    const { usageLimit } = runtime.guard;
    if (usageLimit) {
      runtime.guard.usageLimit = { ...usageLimit, retriedFor: reset };
      runtime.guard.lastNudgeAt = runtime.clock.now();
    }
  };
};

/**
 * A prompt can become unsafe between observation and Enter. An uncertain
 * wake consumes cooldown only, preserving job allowance and approvals.
 *
 * @param {TmuxDriver} driver - The active session
 * @param {Extract<GuardAction, {type:'heartbeat'|'nudge'}>} action - Planned wake
 * @param {GuardState} planned - Guard state after confirmation
 * @returns {Promise<void>}
 */
export const sendWake = async (driver, action, planned) => {
  const { runtime } = driver;
  const retryAt = action.type === 'nudge' ? action.usageRetry : undefined;
  /** Commit the original batch only when its turn has been accepted. */
  const onReply = async () => {
    const { signature, selfTyped, outstanding, usageLimit } = runtime.guard;
    runtime.guard = {
      ...planned,
      signature,
      selfTyped,
      outstanding,
      usageLimit,
    };
    if (action.type === 'nudge') {
      if (action.recover !== undefined) {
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
      // Measure the final response interval from confirmation.
      runtime.guard.lastNudgeAt = runtime.clock.now();
      await recordAnswers(runtime, action.approvalRefs);
    }
    await runtime.logNudge({
      reason: action.type === 'nudge' ? 'work' : 'heartbeat',
      jobIds: action.type === 'nudge' ? action.jobIds : [],
    });
  };
  const delivery = await driver.typeLine(action.text, {
    onReply,
    onSubmit: usageProbe(runtime, retryAt),
    approvalRefs: action.type === 'nudge' ? action.approvalRefs : undefined,
    requests: action.type === 'nudge' ? action.requests : undefined,
    kind: retryAt === undefined ? action.type : 'usage',
    recover: action.type === 'nudge' ? action.recover : undefined,
  });
  if (delivery !== 'sent') {
    const reason =
      delivery === 'uncertain'
        ? 'delivery uncertain'
        : 'could not send to pane';
    if (delivery === 'uncertain') {
      runtime.guard.lastBatchAt = planned.lastBatchAt;
    }
    runtime.guard.wakeReason =
      runtime.guard.submission && !runtime.guard.outstanding?.provisional
        ? 'nudge pending submit'
        : reason;
    return;
  }
  await onReply();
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

/**
 * A heartbeat with back-off when nothing waits: each one in a row waits for the
 * next step of the schedule.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {{ now: number, settings: GuardSettings }} input - The current time
 * and the guard settings
 * @returns {GuardAction | null} The heartbeat, if one is due
 */
const heartbeatAction = (state, { now, settings }) => {
  const schedule = settings.heartbeatAfterMin;
  if (schedule.length === 0) {
    return null;
  }

  const step =
    schedule[Math.min(state.heartbeatsInRow, schedule.length - 1)] ?? 0;
  const since =
    now -
    Math.max(state.lastActivityAt, state.lastHeartbeatAt, state.lastNudgeAt);
  if (since < step * 60_000) {
    return null;
  }

  state.lastHeartbeatAt = now;
  state.heartbeatsInRow += 1;

  return { type: 'heartbeat', text: HEARTBEAT_TEXT };
};

/**
 * What wakes a quiet orchestrator, if anything: a restart after ignored nudges,
 * a nudge for waiting work, or a heartbeat with back-off when nothing waits.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {object} input - The tick's inputs
 * @param {number} input.now - The current time
 * @param {boolean} input.fresh - New work at a ready tmux prompt
 * @param {number} input.idleMs - How long the agent has been idle
 * @param {PendingWork} input.pending - The waiting work
 * @param {GuardSettings} input.settings - The guard settings
 * @returns {GuardAction | null} The action, if one is due
 */
export const wakeAction = (
  state,
  { now, idleMs, pending, settings, fresh }
) => {
  if (!hasPendingWork(pending)) {
    return heartbeatAction(state, { now, settings });
  }

  const exhausted =
    state.doctor?.phase === 'gave up' ? state.doctor : undefined;
  const restart = !exhausted && ignoredRestart(state, now, idleMs, settings);
  if (restart) {
    return restart;
  }

  if (!fresh && idleMs < settings.nudgeAfterIdleSec * 1000) {
    state.wakeReason = 'idle threshold';

    return null;
  }

  if (state.lastBatchAt !== null && now - state.lastBatchAt < 60_000) {
    state.wakeReason = 'nudge cooldown';

    return null;
  }

  if (exhausted) {
    // Retry new keys until sendWake commits
    // their receipts, without spending batch slots on the exhausted work.
    return planBatch(state, pending, now, {
      cooldown: Infinity,
      excluded: new Set(doctorParticipants(exhausted)),
    });
  }
  return planBatch(state, pending, now, {
    cooldown:
      idleMs < settings.nudgeAfterIdleSec * 1000
        ? Infinity
        : settings.nudgeCooldownSec * 1000,
  });
};

/**
 * @param {PaneObservation} observation - Current pane
 * @returns {boolean | undefined}
 * Whether the unreadable frame can be treated as a redraw.
 */
export const isRedraw = observation =>
  observation.unreadable &&
  !observation.busy &&
  !observation.activity &&
  !observation.screen &&
  !observation.prompt &&
  !observation.dialog;

/**
 * @param {GuardState} state - Guard snapshot
 * @param {PaneObservation} observation - Live pane
 * @param {PendingWork} pending - Work below the job cap
 * @returns {string | boolean | undefined}
 * The displaced message key or a truthy pending-work indicator.
 */
const discardedInput = (state, observation, pending) =>
  state.submission?.empty &&
  observation.ready &&
  !observation.draft &&
  !observation.activity &&
  (state.submission.messageKey || hasPendingWork(pending));

/**
 * @param {GuardState} state - Guard snapshot
 * @param {PaneObservation} observation - Live pane
 * @param {PendingWork} pending - Work below the job cap
 * @param {number} now - Capture time
 * @returns {GuardAction[] | null}
 * Guard actions for the submission, or null if there is no pass to run.
 */
export const submissionPass = (state, observation, pending, now) => {
  const quiet = !observation.busy && !observation.dialog && !observation.prompt;
  if (
    quiet &&
    (observation.stuckInput || discardedInput(state, observation, pending))
  ) {
    const plan = hasPendingWork(pending)
      ? () => planBatch(state, pending, now, { cooldown: 0 })
      : undefined;
    return watchSubmission(state, observation.stuckInput ?? '', now, plan);
  }
  if (quiet || observation.activity) {
    state.submission = null;
  }
  return null;
};
