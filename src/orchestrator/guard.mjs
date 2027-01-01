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
 * CLI only tries again on a new prompt) and says when it is back. When the CLI
 * waits on the menu it opens on a limit, the retry is a restart that continues
 * the conversation.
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

import {
  ALERT_COOLDOWN_MS,
  JOB_NUDGE_CAP,
  MAX_ALERT_KEYS,
  STALE_PENDING_MS,
} from './constants.mjs';
import { hasPendingWork, usageRetryText } from './messages.mjs';
import { screenPass, watchPrompt } from './screens.mjs';
import { limitMenu, retryAt, trackUsageLimit } from './usage-pause.mjs';
import {
  checkBlockers,
  wakeAction,
  watchSubmission,
  submissionPass,
  trackWaiting,
  isRedraw,
} from './wake.mjs';

export { holdsWakes, usageLimitedOf } from './usage-pause.mjs';

/**
 * @import {
 * GuardAction,
 * GuardInput,
 * GuardResult,
 * GuardState,
 * GuardStatus,
 * PaneObservation,
 * PanePrompt,
 * PendingWork,
 * UsageLimitEpisode,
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
  continuedAt: 0,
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
 * The state for a new session, which keeps what outlives one.
 *
 * @param {GuardState} state - The last session's state
 * @param {number} now - The current time
 * @returns {GuardState} A fresh state
 */
export const renewedGuardState = (state, now) => ({
  ...initialGuardState(now),
  lastRestartAt: state.lastRestartAt,
  doctor: state.doctor,
  // A new session ends the alert only once it can be woken.
  blocked: state.blocked,
  alerts: state.alerts,
  recoveredKeys: state.recoveredKeys,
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
    text: `Orchestrator idle for ${Math.round(idleMs / 60_000)} min with work waiting`,
    details: { idleMs, dialog },
  };
};

/**
 * @param {PaneObservation} observation - Live input and controls
 * @returns {boolean | (PanePrompt & { cli: string; }) | undefined}
 * The first blocker in guard order, or a falsy value when clear.
 */
const blockedUsageProbe = ({ busy, dialog, prompt, draft }) =>
  busy || dialog || prompt || draft;

/**
 * No prompt gets past the menu a CLI can open on a limit, so once the reset has
 * passed a restart that continues the conversation takes the nudge's place.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {UsageLimitEpisode} episode - The pause
 * @param {number} now - The current time
 * @returns {GuardAction | null} The restart, if it is due
 */
const menuRestart = (state, episode, now) => {
  const due = retryAt(episode);
  if (now < due || episode.retriedFor === due) {
    return null;
  }

  state.usageLimit = { ...episode, retriedFor: due };
  state.lastRestartAt = now;

  return { type: 'restart', reason: 'its usage limit should have reset' };
};

/**
 * One nudge once the reset has passed and the notice still shows: the CLI only
 * tries again on a new prompt.
 *
 * @param {GuardState} state - The guard state, updated in place
 * @param {object} input - The tick's inputs
 * @param {number} input.now - The current time
 * @param {PaneObservation} input.observation - What the session shows
 * @param {PendingWork} input.pending - The waiting work
 * @returns {GuardAction | null} The nudge or restart, if one is due
 */
const usageRetry = (state, { now, observation, pending }) => {
  const episode = state.usageLimit;
  if (!episode || !observation.limited) {
    return null;
  }

  if (limitMenu(observation.prompt)) {
    return menuRestart(state, episode, now);
  }

  if (blockedUsageProbe(observation)) {
    return null;
  }

  const due = retryAt(episode);
  const recovering =
    observation.stuckInput && state.outstanding?.kind === 'usage';
  if (now < due || (episode.retriedFor === due && !recovering)) {
    return null;
  }

  /** @returns {GuardAction} Retry only after the current reset. */
  const plan = () => {
    state.lastNudgeAt = now;
    return {
      type: 'nudge',
      usageRetry: due,
      text: usageRetryText(pending),
      requests: pending.requests,
      jobIds: [],
      approvalRefs: [],
    };
  };
  if (observation.stuckInput || state.submission?.empty) {
    const [action] = watchSubmission(
      state,
      observation.stuckInput ?? '',
      now,
      plan
    );
    return action ?? null;
  }
  return plan();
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
 * A pass while paused on a usage limit: only the pause's own alerts, dialogs,
 * other prompts that would hold the retry back, and the retry after the reset.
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
  const prompt = limitMenu(observation.prompt) ? null : observation.prompt;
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
      watchPrompt(state, { ...observation, prompt }, now),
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

  if (isRedraw(observation)) {
    const waiting = state.submission !== null;
    state.wakeReason = waiting ? 'nudge pending submit' : previous.wakeReason;
    return {
      state,
      status: waiting ? 'nudge pending submit' : 'idle',
      idleMs: now - state.lastActivityAt,
      pending,
      actions: [],
    };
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

  return activeResult(
    { now, state, observation, pending, settings, dialogAlertMs },
    limitAlert
  );
};

/**
 * @param {GuardInput} input - Guard after activity and limit checks
 * @param {GuardAction|null} limitAlert - Usage restoration notice
 * @returns {GuardResult} Actions for an active session
 */
const activeResult = (
  { now, state, observation, pending, settings, dialogAlertMs },
  limitAlert
) => {
  const idleMs = now - state.lastActivityAt;
  const { fresh, waitMs } = trackWaiting(state, observation, pending, now);
  const quiet = !observation.busy && !observation.dialog && !observation.prompt;
  const submission = submissionPass(state, observation, pending, now);
  if (submission) {
    return {
      state,
      status: 'nudge pending submit',
      idleMs,
      pending,
      actions: submission,
    };
  }
  const stale = waitMs >= STALE_PENDING_MS;
  const actions = [
    limitAlert,
    watchDialog(state, observation, { now, dialogAlertMs }),
    watchPrompt(state, observation, now),
    stale && !observation.prompt
      ? staleAlert(state, { now, idleMs: waitMs, dialog: observation.dialog })
      : null,
    quiet && !observation.draft
      ? wakeAction(state, { now, idleMs, pending, settings, fresh })
      : null,
  ].filter(action => action !== null);

  return {
    state,
    status: statusOf({ busy: observation.busy, stale }),
    idleMs,
    pending,
    actions,
  };
};
