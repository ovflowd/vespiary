import { HEARTBEAT_TEXT, nudgeText } from "./messages.js";

/** @import { PendingWork } from './messages.js' */

/**
 * The waker/guard policy (port of the legacy `orch_guard.py` and `codex_watch.sh`), as a pure function of what the
 * pane shows, what work waits, the settings and the time. The controller feeds it a snapshot every tick and carries
 * out the actions; tests drive it with a manual clock.
 *
 * Lessons it encodes: an orchestrator once ended a turn with nothing armed to wake it and believed four reviews were
 * still running; nothing woke it for 11 h. Hence finished-but-unacknowledged jobs count as waiting work (at most two
 * nudges per job, so a job it will not ack cannot loop), and a heartbeat with back-off pokes it when nothing is
 * flagged at all. Two nudges without effect escalate to a restart (`--continue` keeps the conversation). It never
 * types while a dialog is open: a keypress could answer it.
 */

export const STALE_PENDING_MS = 15 * 60_000;
export const STALE_ALERT_MS = 30 * 60_000;
export const ALERT_COOLDOWN_MS = 60 * 60_000;
export const JOB_NUDGE_CAP = 2;
const NUDGES_BEFORE_RESTART = 2;
const MAX_ALERT_KEYS = 200;

/**
 * @typedef {object} GuardSettings
 * @property {number} nudgeAfterIdleSec
 * @property {number} nudgeCooldownSec
 * @property {number} restartAfterIdleSec
 * @property {number} restartMinIntervalSec
 * @property {number[]} heartbeatAfterMin
 */

/**
 * @typedef {object} GuardState
 * @property {string | null} signature      pane fingerprint at the last snapshot
 * @property {number} lastActivityAt        last change made by the agent itself (or seen busy), not by our typing
 * @property {boolean} selfTyped            we typed without a fresh snapshot: the next change is ours
 * @property {number} lastNudgeAt
 * @property {number} lastHeartbeatAt
 * @property {number} lastRestartAt
 * @property {number} nudgesInRow           nudges since the agent last did something
 * @property {number} heartbeatsInRow       heartbeats since work was last flagged
 * @property {Record<string, number>} jobNudges  nudges that listed each unacknowledged job
 * @property {Record<string, number>} alerts     last time each alert key fired
 * @property {{ signature: string, since: number } | null} dialog
 */

/**
 * @typedef {object} Observation
 * @property {boolean} alive
 * @property {boolean} busy
 * @property {boolean} dialog
 * @property {string | null} signature
 */

/**
 * @typedef {{ type: 'nudge', text: string, jobIds: string[] } | { type: 'heartbeat', text: string }
 *   | { type: 'restart', reason: string } | { type: 'alert', kind: string, level: 'warn' | 'error', text: string }}
 *   GuardAction
 */

/** @typedef {'working' | 'idle' | 'stale' | 'stopped'} GuardStatus */

/**
 * @param {number} now
 * @returns {GuardState}
 */
export function initialGuardState(now) {
  return {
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
  };
}

/**
 * Records that Vespiary typed into the pane: the change it causes is not the agent's activity. With the snapshot taken
 * right after typing, that becomes the new baseline; without one, the next change is attributed to the typing.
 * @param {GuardState} state
 * @param {string | null} signature
 * @returns {GuardState}
 */
export function markTyped(state, signature) {
  return signature ? { ...state, signature, selfTyped: false } : { ...state, selfTyped: true };
}

/**
 * @param {GuardState} state
 * @param {string} key
 * @param {number} now
 */
function alertDue(state, key, now) {
  if (now - (state.alerts[key] ?? 0) < ALERT_COOLDOWN_MS) return false;
  state.alerts[key] = now;
  const keys = Object.keys(state.alerts);
  if (keys.length > MAX_ALERT_KEYS) {
    for (const old of keys
      .toSorted((a, b) => (state.alerts[a] ?? 0) - (state.alerts[b] ?? 0))
      .slice(0, keys.length / 2)) {
      delete state.alerts[old];
    }
  }
  return true;
}

/**
 * Moves the activity clock when the agent did something: it is busy, or its pane changed and not because we typed.
 * @param {GuardState} state  updated in place
 * @param {Observation} observation
 * @param {number} now
 */
function trackActivity(state, observation, now) {
  if (observation.busy) {
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
    state.selfTyped = false;
    state.signature = observation.signature;
    return;
  }
  if (observation.signature === state.signature) return;
  const ours = state.selfTyped || state.signature === null;
  state.signature = observation.signature;
  state.selfTyped = false;
  if (!ours) {
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
  }
}

/**
 * Times an open dialog and reports one left open too long.
 * @param {GuardState} state  updated in place
 * @param {Observation} observation
 * @param {number} now
 * @param {number} dialogAlertMs
 * @returns {GuardAction | null}
 */
function watchDialog(state, observation, now, dialogAlertMs) {
  if (!observation.dialog || !observation.signature) {
    state.dialog = null;
    return null;
  }
  if (state.dialog?.signature !== observation.signature) {
    state.dialog = { signature: observation.signature, since: now };
  }
  const openMs = now - state.dialog.since;
  if (openMs < dialogAlertMs || !alertDue(state, `dialog:${observation.signature}`, now)) return null;
  return {
    type: "alert",
    kind: "orchestrator.dialog",
    level: "warn",
    text: `The orchestrator has shown a confirmation dialog for ${Math.round(openMs / 60_000)} min. Vespiary never answers dialogs: attach to its session (vespiary orchestrator attach) to answer it.`,
  };
}

/**
 * What wakes a quiet orchestrator, if anything: a restart after ignored nudges, a nudge for waiting work, or a
 * heartbeat with back-off when nothing waits.
 * @param {GuardState} state  updated in place
 * @param {object} input
 * @param {number} input.now
 * @param {number} input.idleMs
 * @param {PendingWork} input.pending
 * @param {GuardSettings} input.settings
 * @returns {GuardAction | null}
 */
function wakeAction(state, { now, idleMs, pending, settings }) {
  const hasPending = pending.requests.length > 0 || pending.jobs.length > 0 || pending.approvals.length > 0;
  if (!hasPending) {
    if (settings.heartbeatAfterMin.length === 0) return null;
    const step =
      settings.heartbeatAfterMin[Math.min(state.heartbeatsInRow, settings.heartbeatAfterMin.length - 1)] ?? 0;
    const since = now - Math.max(state.lastActivityAt, state.lastHeartbeatAt, state.lastNudgeAt);
    if (since < step * 60_000) return null;
    state.lastHeartbeatAt = now;
    state.heartbeatsInRow += 1;
    return { type: "heartbeat", text: HEARTBEAT_TEXT };
  }
  const restartDue =
    state.nudgesInRow >= NUDGES_BEFORE_RESTART &&
    idleMs >= settings.restartAfterIdleSec * 1000 &&
    now - state.lastRestartAt >= settings.restartMinIntervalSec * 1000;
  if (restartDue) {
    const reason = `idle ${Math.round(idleMs / 60_000)} min after ${state.nudgesInRow} nudges`;
    state.lastRestartAt = now;
    state.nudgesInRow = 0;
    return { type: "restart", reason };
  }
  if (idleMs < settings.nudgeAfterIdleSec * 1000 || now - state.lastNudgeAt < settings.nudgeCooldownSec * 1000) {
    return null;
  }
  const jobIds = pending.jobs.map((job) => job.id);
  for (const id of jobIds) state.jobNudges[id] = (state.jobNudges[id] ?? 0) + 1;
  state.lastNudgeAt = now;
  state.nudgesInRow += 1;
  return { type: "nudge", text: nudgeText(pending), jobIds };
}

/**
 * @param {object} input
 * @param {number} input.now
 * @param {GuardState} input.state
 * @param {Observation} input.observation
 * @param {PendingWork} input.pending
 * @param {GuardSettings} input.settings
 * @param {number} input.dialogAlertMs     a dialog open this long is reported to the humans
 * @returns {{ state: GuardState, status: GuardStatus, idleMs: number, pending: PendingWork, actions: GuardAction[] }}
 */
export function evaluateGuard({ now, state: previous, observation, pending: allPending, settings, dialogAlertMs }) {
  const state = { ...previous, jobNudges: { ...previous.jobNudges }, alerts: { ...previous.alerts } };
  /** @type {GuardAction[]} */
  const actions = [];

  for (const id of Object.keys(state.jobNudges)) {
    if (!allPending.jobs.some((job) => job.id === id)) delete state.jobNudges[id];
  }
  const pending = {
    ...allPending,
    jobs: allPending.jobs.filter((job) => (state.jobNudges[job.id] ?? 0) < JOB_NUDGE_CAP),
  };
  const hasPending = pending.requests.length > 0 || pending.jobs.length > 0 || pending.approvals.length > 0;

  if (!observation.alive) {
    return { state: { ...state, signature: null, dialog: null }, status: "stopped", idleMs: 0, pending, actions };
  }

  trackActivity(state, observation, now);
  const idleMs = now - state.lastActivityAt;
  const dialogAlert = watchDialog(state, observation, now, dialogAlertMs);
  if (dialogAlert) actions.push(dialogAlert);

  const stale = !observation.busy && hasPending && idleMs >= STALE_PENDING_MS;
  if (stale && idleMs >= STALE_ALERT_MS && alertDue(state, "stale", now)) {
    actions.push({
      type: "alert",
      kind: "orchestrator.stale",
      level: "warn",
      text: `The orchestrator has been idle for ${Math.round(idleMs / 60_000)} min with work waiting (dialog open: ${observation.dialog ? "yes" : "no"}).`,
    });
  }

  if (hasPending) state.heartbeatsInRow = 0;
  const wake = observation.busy || observation.dialog ? null : wakeAction(state, { now, idleMs, pending, settings });
  if (wake) actions.push(wake);

  /** @type {GuardStatus} */
  const status = observation.busy ? "working" : stale ? "stale" : "idle";
  return { state, status, idleMs, pending, actions };
}
