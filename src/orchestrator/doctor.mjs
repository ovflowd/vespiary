import { MAX_LISTED } from './constants.mjs';
import { recordAnswers } from './decisions.mjs';
import { doctorAction, observeDoctor } from './doctor-policy.mjs';
import { nudgeText, validDecision, workForTimeouts } from './messages.mjs';
import { promptInput } from './pane-input.mjs';
import { captureSessionView } from './session-view.mjs';
import { endAlerts } from './start-backoff.mjs';

/** @import { SetupScreen } from '#providers/types.d.ts' */
/** @import { TmuxDriver } from './tmux/driver.mjs' */
/**
 * @import {
 *   DoctorState,
 *   GuardResult,
 *   GuardState,
 *   PendingWork,
 *   Session,
 * } from './types.d.ts'
 */

/**
 * Recheck the same styled input used for delivery before waking or restarting.
 * @param {TmuxDriver} driver - Active session
 * @param {Session} session - Running provider
 * @returns {Promise<"agent busy" | "dialog or selection open" |
 * "draft in prompt" | "no readable prompt" | "usage limit" | SetupScreen |
 * undefined>}
 * The reason typing is blocked, or undefined for a verified blank prompt.
 */
const promptBlocker = async (driver, session) => {
  const { hints, text, view } = await captureSessionView(driver, session);

  if (view.busy) {
    return 'agent busy';
  }
  if (view.dialog || view.prompt) {
    return 'dialog or selection open';
  }
  if (view.screen) {
    return view.screen;
  }
  if (view.limited) {
    return 'usage limit';
  }
  const input = promptInput(text, hints);
  if (input) {
    return 'draft in prompt';
  }
  return view.ready && input === '' ? undefined : 'no readable prompt';
};

/**
 * Keep the legacy flag in sync when a later check clears the blocker.
 * @param {DoctorState} state - Current episode
 * @param {string} [reason] - Public description without terminal contents
 */
const setBlocker = (state, reason) => {
  state.blocked = Boolean(reason);
  if (reason) {
    state.blockedReason = reason;
  } else {
    delete state.blockedReason;
  }
};

/**
 * Use the normal delivery receipts without claiming a successful nudge
 * when the CLI redraws before confirming the turn.
 * @param {TmuxDriver} driver - Active session
 * @param {PendingWork} pending - This instance's work
 */
const wakeDoctor = async (driver, pending) => {
  const { runtime } = driver;
  const now = runtime.clock.now();
  const approvals = pending.approvals
    .filter(validDecision)
    .slice(0, MAX_LISTED);
  const approvalRefs = approvals.map(item => item.ref);
  /**
   * A turn can also be confirmed on a later pass.
   *
   * @returns {Promise<void>}
   */
  const onReply = () => recordAnswers(runtime, approvalRefs);
  const delivery = await driver.typeLine(nudgeText({ ...pending, approvals }), {
    kind: 'direct',
    requests: pending.requests,
    approvalRefs,
    onReply,
  });
  if (delivery === 'uncertain') {
    runtime.guard.wakeReason = 'delivery uncertain';
    runtime.guard.lastBatchAt = now;
  }
  if (delivery === 'sent') {
    runtime.guard.lastNudgeAt = now;
    await onReply();
    await runtime.logNudge({ by: 'doctor', reason: 'stale status' });
  }
};

/**
 * Resume only after the doctor's final blank composer check.
 * @param {TmuxDriver} driver - Active session
 */
const recover = async driver => {
  await driver.tmux.killSession();
  driver.usage.clear();
  driver.runtime.guard.lastRestartAt = driver.runtime.clock.now();
  await driver.runtime.logRestart('stale status', 'doctor');
  await driver.relaunch('the doctor restarted it after a stale status');
};

/**
 * Persist the attempt before sending keys or restarting across a leader change.
 * @param {TmuxDriver} driver - Active session
 * @param {PendingWork} pending - Work assigned here
 * @param {DoctorState} state - Episode
 * @param {'wake'|'recover'|'alert'} action - Next intervention
 */
const intervene = async (driver, pending, state, action) => {
  const { runtime } = driver;
  const { session } = runtime;
  if (!session) {
    return;
  }
  const epoch = runtime.ctx.leaderEpoch();
  const { lastStatusAt } = state;
  const now = runtime.clock.now();
  const phases = /** @type {const} */ ({
    wake: 'wake attempted',
    recover: 'recovery attempted',
    alert: 'gave up',
  });
  const priorSince = state.since;
  state.since = now;
  state.phase = phases[action];
  await runtime.saveGuard();
  await runtime.services.audit.record({
    actor: 'doctor',
    via: 'orchestrator',
    action: `orchestrator.doctor.${action}`,
    target: runtime.id,
    data: { lastStatusAt },
  });
  if (action === 'wake') {
    await wakeDoctor(driver, pending);
  } else if (action === 'recover') {
    await driver.sleep(500);
    const reason = await promptBlocker(driver, session);
    if (
      !reason &&
      runtime.active &&
      runtime.ctx.isLeader() &&
      epoch === runtime.ctx.leaderEpoch()
    ) {
      await recover(driver);
    } else if (reason) {
      state.phase = 'wake attempted';
      state.since = priorSince;
      setBlocker(state, reason);
    }
  } else {
    await runtime.alert(
      'orchestrator.doctor',
      'warn',
      `Orchestrator ${runtime.id} has not published status after recovery. Check its tmux session.`
    );
  }
};

/**
 * @param {GuardState} guard - Provider and receipt state
 * @returns {"dialog or selection open" | "nudge pending submit" | "usage limit"
 * | SetupScreen | undefined} The current guard blocker, if one is known.
 */
const guardBlocker = guard => {
  if (guard.usageLimit) {
    return 'usage limit';
  }
  if (guard.screen) {
    return guard.screen.kind;
  }
  if (guard.prompt || guard.dialog) {
    return 'dialog or selection open';
  }
  if (guard.submission) {
    return 'nudge pending submit';
  }
  return undefined;
};

/**
 * @param {TmuxDriver} driver - Active session
 * @param {boolean} active - Provider busy or consuming tokens
 * @returns {"provider activity" | "unconfirmed input" |
 * "waiting for turn confirmation" | undefined}
 * The activity or unsettled submission holding recovery, if any.
 */
const turnBlocker = (driver, active) => {
  if (active) {
    return 'provider activity';
  }
  if (driver.pendingTurn) {
    return 'waiting for turn confirmation';
  }
  return driver.runtime.guard.outstanding ? 'unconfirmed input' : undefined;
};

/**
 * A new status, or no work left from before, ends an episode it gave up on.
 * @param {TmuxDriver['runtime']} runtime - The orchestrator
 * @param {DoctorState|undefined} previous - Last pass
 * @param {DoctorState} state - This pass
 */
const endIfOver = async (runtime, previous, state) => {
  if (previous?.phase === 'gave up' && state.phase !== 'gave up') {
    await endAlerts(runtime, 'orchestrator.doctor', 'Orchestrator caught up');
  }
};

/**
 * Take ownership of automatic nudges during escalation. Keep the guard's
 * usage retry, dialog handling and unconfirmed submissions independent.
 * @param {TmuxDriver} driver - Active session
 * @param {GuardResult} result - Guard plan
 * @param {PendingWork} pending - Work before the guard's nudge cap
 * @param {boolean} active - Provider busy or consuming tokens
 */
export const manageDoctor = async (driver, result, pending, active) => {
  const { runtime } = driver;
  const { session, guard } = runtime;
  if (!session) {
    return;
  }
  const sections = await runtime.services.board.sections();
  const lastStatusAt =
    sections.find(section => section.id === runtime.id)?.updatedAt ?? null;
  const now = runtime.clock.now();
  const previous = guard.doctor;
  const state = observeDoctor(
    previous,
    workForTimeouts(pending, guard),
    lastStatusAt,
    now
  );
  guard.doctor = state;
  result.state.doctor = state;
  await endIfOver(runtime, previous, state);
  const occupied = guardBlocker(result.state);
  const reason = occupied ?? turnBlocker(driver, active);
  const action = doctorAction(state, now, !reason);
  const deferred = action === 'blocked' || (action === 'alert' && occupied);
  setBlocker(state, deferred ? reason : undefined);
  if (occupied || action === 'watch') {
    return;
  }
  result.actions = result.actions.filter(
    item =>
      (item.type === 'alert' && item.kind !== 'orchestrator.stale') ||
      (item.type === 'nudge' && state.phase === 'gave up')
  );
  if (action === 'hold' || action === 'blocked') {
    return;
  }
  const leading = await runtime.stillLeader('checking the orchestrator');
  if (!leading) {
    return;
  }
  if (action !== 'alert') {
    const blocker = await promptBlocker(driver, session);
    setBlocker(state, blocker);
    if (blocker) {
      return;
    }
  }
  await intervene(driver, pending, state, action);
};
