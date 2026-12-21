import { doctorAction, observeDoctor } from './doctor-policy.mjs';
import { nudgeText } from './messages.mjs';
import { blocksTyping, classifyPane, emptyPrompt } from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { PendingWork, Session, DoctorState, GuardResult } from './types.d.ts' */

/**
 * Check again just before replacing a session. A dim suggestion counts as
 * occupied even when the ordinary guard could replace it safely.
 * @param {TmuxDriver} driver - Active session
 * @param {Session} session - Running provider
 */
const safePrompt = async (driver, session) => {
  const { runtime } = driver;
  const hints = runtime.getProvider(session.provider).paneHints;
  const text = await driver.captureInput(hints, true);
  const view = classifyPane(text, hints, runtime.clock.now());
  return (
    view.ready &&
    !blocksTyping(view) &&
    !view.limited &&
    emptyPrompt(text, hints)
  );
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
  const delivery = await driver.typeLine(nudgeText(pending), {
    kind: 'direct',
    preserveSuggestions: true,
    requests: pending.requests,
  });
  if (delivery === 'uncertain') {
    runtime.guard.wakeReason = 'delivery uncertain';
    runtime.guard.lastBatchAt = now;
  }
  if (delivery === 'sent') {
    runtime.guard.lastNudgeAt = now;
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
    const ready = await safePrompt(driver, session);
    if (
      ready &&
      runtime.active &&
      runtime.ctx.isLeader() &&
      epoch === runtime.ctx.leaderEpoch()
    ) {
      await recover(driver);
    } else if (!ready) {
      state.phase = 'wake attempted';
      state.since = priorSince;
      state.blocked = true;
    }
  } else {
    await runtime.alert(
      'orchestrator.doctor',
      'warn',
      `Orchestrator ${runtime.id} has not published status after recovery. Check its tmux session.`
    );
  }
};

/** @param {import('./types.d.ts').GuardState} guard - Provider and receipt state */
const guardOccupied = guard =>
  Boolean(
    guard.usageLimit ||
    guard.screen ||
    guard.prompt ||
    guard.dialog ||
    guard.submission
  );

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
  const state = observeDoctor(previous, pending, lastStatusAt, now);
  guard.doctor = state;
  result.state.doctor = state;
  if (guardOccupied(guard)) {
    return;
  }
  const action = doctorAction(
    state,
    now,
    !active && !driver.pendingTurn && !guard.outstanding
  );
  state.blocked = action === 'blocked';
  if (action === 'watch') {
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
    state.blocked = true;
    const ready = await safePrompt(driver, session);
    if (!ready) {
      return;
    }
    state.blocked = false;
  }
  await intervene(driver, pending, state, action);
};
