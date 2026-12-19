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
 *
 * On its provider's usage limit the CLI refuses every prompt until the reset,
 * which looked like plain idleness: nudges, heartbeats, restarts and stale
 * alerts, all useless, and no word to the humans for hours. So a limit notice
 * pauses all of that, tells everyone once, retries once after the reset (the
 * CLI only tries again on a new prompt) and says when it is back.
 *
 * A CLI with no usable login, or on a fresh home, sits on a sign-in or
 * first-run screen (theme, security notes, folder trust) that no prompt gets
 * past, and a nudge typed there would answer it. Such a screen is a state of
 * its own (needs_login, needs_setup) with one alert and no wakes.
 *
 * A CLI release can add a select dialog of its own (an offer to try a new
 * renderer) that holds every prompt back. Vespiary never answers one: it gets
 * no wakes and, if it stays, one alert naming it, so the session no longer
 * waits on it in silence.
 */

import { describeReset, USAGE_LIMIT_FALLBACK_MS } from '#providers/limits.mjs';

import {
  ALERT_COOLDOWN_MS,
  JOB_NUDGE_CAP,
  MAX_ALERT_KEYS,
  STALE_PENDING_MS,
  USAGE_RESTORED_BUSY_TICKS,
} from './constants.mjs';
import { hasPendingWork, HEARTBEAT_TEXT, usageRetryText } from './messages.mjs';
import { screenPass, watchPrompt } from './screens.mjs';
import {
  checkBlockers,
  ignoredRestart,
  planBatch,
  trackWaiting,
  watchSubmission,
} from './wake.mjs';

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
 *   UsageLimited,
 *   UsageLimitEpisode,
 * } from './types.d.ts'
 */

/**
 * The guard state of a session that just started.
 *
 * @param {number} now - The current time
 * @returns {GuardState} A fresh state
 */
export const initialGuardState = now => ({
  recoveredKeys: [],
  submission: null,
  signature: null,
  lastActivityAt: now,
  selfTyped: false,
  deliveredAt: {},
  awaitingSince: null,
  waitingSince: {},
  wakeReason: null,
  lastNudgeAt: 0,
  lastBatchAt: null,
  lastHeartbeatAt: 0,
  lastRestartAt: 0,
  nudgesInRow: 0,
  heartbeatsInRow: 0,
  jobNudges: {},
  alerts: {},
  dialog: null,
  usageLimit: null,
  screen: null,
  prompt: null,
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
  if (now - (state.alerts[key] ?? -Infinity) < ALERT_COOLDOWN_MS) {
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
  if (observation.busy || observation.activity) {
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
    state.awaitingSince = null;
    state.lastBatchAt = null;
    state.waitingSince = {};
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
    state.awaitingSince = null;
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
 * @param {boolean} input.fresh - New work at a ready tmux prompt
 * @param {number} input.idleMs - How long the agent has been idle
 * @param {PendingWork} input.pending - The waiting work
 * @param {GuardSettings} input.settings - The guard settings
 * @returns {GuardAction | null} The action, if one is due
 */
const wakeAction = (state, { now, idleMs, pending, settings, fresh }) => {
  if (!hasPendingWork(pending)) {
    return heartbeatAction(state, { now, settings });
  }

  const restart = ignoredRestart(state, now, idleMs, settings);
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

  return planBatch(
    state,
    pending,
    now,
    idleMs < settings.nudgeAfterIdleSec * 1000
      ? Infinity
      : settings.nudgeCooldownSec * 1000
  );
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
  if (!alertDue(state, 'stale', now)) {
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
 * Minutes or hours and minutes, for an alert.
 *
 * @param {number} ms - A duration
 * @returns {string} "45 min" or "3 h 20 min"
 */
const duration = ms => {
  const minutes = Math.round(ms / 60_000);

  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/**
 * Starts a usage-limit pause on a notice, or follows one: a newer notice
 * updates its reset, and busy for a few ticks in a row or tokens spent end it.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {PaneObservation} observation - What the session shows
 * @param {{ now: number, settings: GuardSettings }} input - The current time
 * and the guard settings
 * @returns {GuardAction | null} The pause or restored alert, if one is due
 */
const trackUsageLimit = (state, observation, { now, settings }) => {
  const episode = state.usageLimit;
  const limited = observation.limited ?? null;
  if (!episode) {
    if (!limited || observation.busy) {
      return null;
    }

    state.usageLimit = {
      ...limited,
      since: now,
      retriedFor: null,
      busyTicks: 0,
    };

    return settings.usageLimitAlert
      ? {
          type: 'alert',
          kind: 'orchestrator.usage_limited',
          level: 'warn',
          broadcast: true,
          text: `The orchestrator is paused: its provider's usage limit was reached ("${limited.text}"). It resets ${describeReset(limited.resetsAt)}. Running jobs keep going, and messages are saved for when it resumes.`,
        }
      : null;
  }

  const busyTicks = observation.busy ? episode.busyTicks + 1 : 0;
  if (observation.activity || busyTicks >= USAGE_RESTORED_BUSY_TICKS) {
    state.usageLimit = null;
    state.lastActivityAt = now;
    state.nudgesInRow = 0;
    state.awaitingSince = null;

    return settings.usageLimitAlert
      ? {
          type: 'alert',
          kind: 'orchestrator.usage_restored',
          level: 'info',
          broadcast: true,
          text: `The orchestrator is working again after a ${duration(now - episode.since)} pause on its usage limit.`,
        }
      : null;
  }

  const newer = limited && !observation.busy ? limited : {};
  state.usageLimit = { ...episode, ...newer, busyTicks };

  return null;
};

/**
 * When a paused orchestrator is retried: at its reset, or an hour after the
 * notice when it gave none.
 *
 * @param {UsageLimitEpisode} episode - The pause
 * @returns {number} The time
 */
const retryAt = episode =>
  episode.resetsAt ?? episode.since + USAGE_LIMIT_FALLBACK_MS;

/**
 * Whether a headless orchestrator's wakes wait: paused on a usage limit whose
 * retry is not due yet.
 *
 * @param {UsageLimitEpisode | null} episode - The pause, if any
 * @param {number} now - The current time
 * @returns {boolean} True while wakes wait
 */
export const holdsWakes = (episode, now) =>
  episode !== null && now < retryAt(episode);

/**
 * One nudge once the reset has passed and the notice still shows: the CLI only
 * tries again on a new prompt.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {object} input - The tick's inputs
 * @param {number} input.now - The current time
 * @param {PaneObservation} input.observation - What the session shows
 * @param {PendingWork} input.pending - The waiting work
 * @returns {GuardAction | null} The nudge, if one is due
 */
const usageRetry = (state, { now, observation, pending }) => {
  const episode = state.usageLimit;
  if (
    !episode ||
    !observation.limited ||
    observation.busy ||
    observation.dialog
  ) {
    return null;
  }

  const due = retryAt(episode);
  if (now < due || episode.retriedFor === due) {
    return null;
  }

  state.usageLimit = { ...episode, retriedFor: due };
  state.lastNudgeAt = now;

  return {
    type: 'nudge',
    text: usageRetryText(pending),
    jobIds: [],
    approvalRefs: [],
  };
};

/**
 * The pause as the status shows it.
 *
 * @param {UsageLimitEpisode | null} episode - The pause, if any
 * @returns {UsageLimited | null} Its notice, reset and start
 */
export const usageLimitedOf = episode =>
  episode
    ? { text: episode.text, resetsAt: episode.resetsAt, since: episode.since }
    : null;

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
 * A pass while paused on a usage limit: only the pause's own alerts, dialogs
 * and the retry after the reset.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {object} input - The tick's inputs
 * @param {number} input.now - The current time
 * @param {PaneObservation} input.observation - What the session shows
 * @param {PendingWork} input.pending - The waiting work
 * @param {number} input.dialogAlertMs - The dialog alert threshold
 * @param {(GuardAction | null)[]} earlier - Actions already decided
 * @returns {GuardResult} The new state, the status and the actions
 */
const pausedResult = (state, input, earlier) => {
  const { now, observation, pending, dialogAlertMs } = input;
  state.waitingSince = {};
  state.wakeReason = hasPendingWork(pending) ? 'usage limit' : null;

  return {
    state,
    status: observation.busy ? 'working' : 'idle',
    idleMs: now - state.lastActivityAt,
    pending,
    actions: [
      ...earlier,
      watchDialog(state, observation, { now, dialogAlertMs }),
      usageRetry(state, { now, observation, pending }),
    ].filter(action => action !== null),
  };
};

/**
 * The pass over a session that is gone: nothing it showed counts any more.
 *
 * @param {GuardState} state - The guard state
 * @param {PendingWork} pending - The waiting work
 * @returns {GuardResult} The stopped result
 */
const stoppedResult = (state, pending) => ({
  state: {
    ...state,
    recoveredKeys: [],
    submission: null,
    signature: null,
    dialog: null,
    screen: null,
    prompt: null,
  },
  status: 'stopped',
  idleMs: 0,
  pending,
  actions: [],
});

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
  checkBlockers(state, observation, allPending, pending);
  if (!observation.alive) {
    return stoppedResult(state, pending);
  }

  trackActivity(state, observation, now);
  const screened = screenPass(state, observation, { now, pending });
  if (screened) {
    return screened;
  }

  const limitAlert = trackUsageLimit(state, observation, { now, settings });
  if (state.usageLimit) {
    return pausedResult(state, { now, observation, pending, dialogAlertMs }, [
      limitAlert,
    ]);
  }

  const idleMs = now - state.lastActivityAt;
  const { fresh, waitMs } = trackWaiting(state, observation, pending, now);
  const quiet = !observation.busy && !observation.dialog && !observation.prompt;
  if (quiet && observation.stuckInput) {
    const actions = watchSubmission(
      state,
      pending,
      observation.stuckInput,
      now
    );
    return { state, status: 'nudge pending submit', idleMs, pending, actions };
  }
  state.submission = null;
  const stale = waitMs >= STALE_PENDING_MS;
  const actions = [
    limitAlert,
    watchDialog(state, observation, { now, dialogAlertMs }),
    watchPrompt(state, observation, now),
    stale && !observation.prompt
      ? staleAlert(state, { now, idleMs: waitMs, dialog: observation.dialog })
      : null,
    quiet ? wakeAction(state, { now, idleMs, pending, settings, fresh }) : null,
  ].filter(action => action !== null);

  return {
    state,
    status: statusOf({ busy: observation.busy, stale }),
    idleMs,
    pending,
    actions,
  };
};
