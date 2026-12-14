/**
 * The waker/guard policy, as a pure function of what the pane shows, what work
 * waits, the settings and the time. The controller feeds it a snapshot every
 * tick and carries out the actions; tests drive it with a manual clock.
 *
 * Lessons it encodes: an orchestrator once ended a turn with nothing armed to
 * wake it and believed four reviews were still running; nothing woke it for 11
 * h. Hence finished-but-unacknowledged jobs count as waiting work (at most two
 * nudges per job, so a job it will not ack cannot loop), and a heartbeat with
 * back-off pokes it when nothing is flagged at all. Two nudges without effect
 * escalate to a restart (`--continue` keeps the conversation). It never types
 * while a dialog is open: a keypress could answer it.
 */

import {
  ALERT_COOLDOWN_MS,
  JOB_NUDGE_CAP,
  MAX_ALERT_KEYS,
  NUDGES_BEFORE_RESTART,
  STALE_ALERT_MS,
  STALE_PENDING_MS,
} from './constants.mjs';
import { hasPendingWork, HEARTBEAT_TEXT, nudgeText } from './messages.mjs';

/**
 * @import {
 *   GuardAction,
 *   GuardInput,
 *   GuardResult,
 *   GuardSettings,
 *   GuardState,
 *   GuardStatus,
 *   PaneObservation,
 *   PendingWork,
 * } from './types.d.ts'
 */

/**
 * The guard state of a session that just started.
 *
 * @param {number} now - The current time
 * @returns {GuardState} A fresh state
 */
export const initialGuardState = now => ({
  signature: null,
  lastActivityAt: now,
  selfTyped: false,
  lastNudgeAt: 0,
  lastHeartbeatAt: 0,
  lastRestartAt: 0,
  nudgesInRow: 0,
  heartbeatsInRow: 0,
  jobNudges: {},
  alerts: {},
  dialog: null,
});

/**
 * Records that Vespiary typed into the pane: the change it causes is not the
 * agent's activity. With the snapshot taken right after typing, that becomes
 * the new baseline; without one, the next change is attributed to the typing.
 *
 * @param {GuardState} state - The guard state
 * @param {string | null} signature - The pane's signature right after typing,
 * if it could be read
 * @returns {GuardState} The new state
 */
export const markTyped = (state, signature) =>
  signature
    ? { ...state, signature, selfTyped: false }
    : { ...state, selfTyped: true };

/**
 * Whether an alert may fire now, marking it fired; the oldest half of the keys
 * is dropped when there are too many.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {string} key - The alert's key
 * @param {number} now - The current time
 * @returns {boolean} True when it is not in its cooldown
 */
const alertDue = (state, key, now) => {
  if (now - (state.alerts[key] ?? 0) < ALERT_COOLDOWN_MS) {
    return false;
  }

  state.alerts[key] = now;
  const keys = Object.keys(state.alerts);
  if (keys.length > MAX_ALERT_KEYS) {
    const oldest = keys
      .toSorted((a, b) => (state.alerts[a] ?? 0) - (state.alerts[b] ?? 0))
      .slice(0, keys.length / 2);
    for (const old of oldest) {
      delete state.alerts[old];
    }
  }

  return true;
};

/**
 * Moves the activity clock when the agent did something: it is busy, or its
 * pane changed and not because we typed.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the pane shows
 * @param {number} now - The current time
 * @returns {void}
 */
const trackActivity = (state, observation, now) => {
  if (observation.busy) {
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
    state.selfTyped = false;
    state.signature = observation.signature;

    return;
  }

  if (observation.signature === state.signature) {
    return;
  }

  const ours = state.selfTyped || state.signature === null;
  state.signature = observation.signature;
  state.selfTyped = false;

  if (!ours) {
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
  }
};

/**
 * Times an open dialog and reports one left open too long.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the pane shows
 * @param {{ now: number, dialogAlertMs: number }} clock - The current time and
 * the alert threshold
 * @returns {GuardAction | null} The alert, if one is due
 */
const watchDialog = (state, observation, { now, dialogAlertMs }) => {
  if (!observation.dialog || !observation.signature) {
    state.dialog = null;

    return null;
  }

  if (state.dialog?.signature !== observation.signature) {
    state.dialog = { signature: observation.signature, since: now };
  }

  const openMs = now - state.dialog.since;
  if (
    openMs < dialogAlertMs ||
    !alertDue(state, `dialog:${observation.signature}`, now)
  ) {
    return null;
  }

  return {
    type: 'alert',
    kind: 'orchestrator.dialog',
    level: 'warn',
    text: `The orchestrator has shown a confirmation dialog for ${Math.round(openMs / 60_000)} min. Vespiary never answers dialogs: attach to its session (vespiary orchestrator attach) to answer it.`,
  };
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
 * @param {number} input.idleMs - How long the agent has been idle
 * @param {PendingWork} input.pending - The waiting work
 * @param {GuardSettings} input.settings - The guard settings
 * @returns {GuardAction | null} The action, if one is due
 */
const wakeAction = (state, { now, idleMs, pending, settings }) => {
  if (!hasPendingWork(pending)) {
    return heartbeatAction(state, { now, settings });
  }

  const restartDue =
    state.nudgesInRow >= NUDGES_BEFORE_RESTART &&
    idleMs >= settings.restartAfterIdleSec * 1000 &&
    now - state.lastRestartAt >= settings.restartMinIntervalSec * 1000;
  if (restartDue) {
    const reason = `idle ${Math.round(idleMs / 60_000)} min after ${state.nudgesInRow} nudges`;
    state.lastRestartAt = now;
    state.nudgesInRow = 0;

    return { type: 'restart', reason };
  }

  if (
    idleMs < settings.nudgeAfterIdleSec * 1000 ||
    now - state.lastNudgeAt < settings.nudgeCooldownSec * 1000
  ) {
    return null;
  }

  const jobIds = pending.jobs.map(job => job.id);
  for (const id of jobIds) {
    state.jobNudges[id] = (state.jobNudges[id] ?? 0) + 1;
  }

  state.lastNudgeAt = now;
  state.nudgesInRow += 1;

  return { type: 'nudge', text: nudgeText(pending), jobIds };
};

/**
 * The work that may still be nudged about: jobs nudged about too often drop
 * out, and counts of jobs no longer waiting are forgotten.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PendingWork} pending - All waiting work
 * @returns {PendingWork} The work to nudge about
 */
const nudgeableWork = (state, pending) => {
  const waiting = new Set(pending.jobs.map(job => job.id));
  for (const id of Object.keys(state.jobNudges)) {
    if (!waiting.has(id)) {
      delete state.jobNudges[id];
    }
  }

  return {
    ...pending,
    jobs: pending.jobs.filter(
      job => (state.jobNudges[job.id] ?? 0) < JOB_NUDGE_CAP
    ),
  };
};

/**
 * Reports work left waiting too long while the agent sits idle.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {{ now: number, idleMs: number, dialog: boolean }} input - The current
 * time, the idle time and whether a dialog is open
 * @returns {GuardAction | null} The alert, if one is due
 */
const staleAlert = (state, { now, idleMs, dialog }) => {
  if (idleMs < STALE_ALERT_MS || !alertDue(state, 'stale', now)) {
    return null;
  }

  return {
    type: 'alert',
    kind: 'orchestrator.stale',
    level: 'warn',
    text: `The orchestrator has been idle for ${Math.round(idleMs / 60_000)} min with work waiting (dialog open: ${dialog ? 'yes' : 'no'}).`,
  };
};

/**
 * The session's status for the dashboard.
 *
 * @param {{ busy: boolean, stale: boolean }} view - Whether it is busy, and
 * whether work went stale
 * @returns {GuardStatus} The status
 */
const statusOf = ({ busy, stale }) => {
  if (busy) {
    return 'working';
  }

  return stale ? 'stale' : 'idle';
};

/**
 * One guard pass: tracks the agent's activity and dialogs, and decides which
 * alerts, nudges, heartbeats or restarts are due.
 *
 * @param {GuardInput} input - The tick's snapshot
 * @returns {GuardResult} The new state, the status and the actions to carry out
 */
export const evaluateGuard = ({
  now,
  state: previous,
  observation,
  pending: allPending,
  settings,
  dialogAlertMs,
}) => {
  const state = {
    ...previous,
    jobNudges: { ...previous.jobNudges },
    alerts: { ...previous.alerts },
  };
  const pending = nudgeableWork(state, allPending);
  if (!observation.alive) {
    return {
      state: { ...state, signature: null, dialog: null },
      status: 'stopped',
      idleMs: 0,
      pending,
      actions: [],
    };
  }

  trackActivity(state, observation, now);
  const idleMs = now - state.lastActivityAt;
  const waiting = hasPendingWork(pending);
  const stale = !observation.busy && waiting && idleMs >= STALE_PENDING_MS;
  if (waiting) {
    state.heartbeatsInRow = 0;
  }

  const quiet = !observation.busy && !observation.dialog;
  const actions = [
    watchDialog(state, observation, { now, dialogAlertMs }),
    stale
      ? staleAlert(state, { now, idleMs, dialog: observation.dialog })
      : null,
    quiet ? wakeAction(state, { now, idleMs, pending, settings }) : null,
  ].filter(action => action !== null);

  return {
    state,
    status: statusOf({ busy: observation.busy, stale }),
    idleMs,
    pending,
    actions,
  };
};
