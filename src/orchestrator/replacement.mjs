import { ACCOUNT_WAIT_ALERT_MS, REDRAW_MS } from './constants.mjs';
import { unconfirmedLogin } from './login-screen.mjs';
import { releaseMessage } from './message-queue.mjs';
import { promptInput } from './pane-input.mjs';
import { captureSessionView } from './session-view.mjs';
import { providerReady } from './setup.mjs';
import { endPause, limitMenu } from './usage-pause.mjs';

/** @import { Orchestrator } from './controller.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { GuardState, Session, TmuxProbe } from './types.d.ts' */

export const WAITING = 'Account change is waiting: ';

const DRAFT = 'draft in prompt';

const UNREADABLE = 'no readable prompt';

/**
 * An automatic wake left in the prompt is still queued, or rebuilt from its
 * work, for the next session. A person's direct message exists only there.
 * @param {GuardState} guard - Active session
 * @param {string} input - Prompt contents
 * @returns {boolean}
 * Whether the unsent text can safely be rebuilt after replacement.
 */
const replayable = ({ outstanding }, input) =>
  outstanding?.input === input &&
  !outstanding.provisional &&
  (outstanding.kind !== 'direct' || outstanding.obsolete === true);

/**
 * Text that can go with its session. A queued message seen here was never
 * submitted, so it is noted for the next one.
 * @param {Orchestrator['tmuxDriver']} driver - Active session
 * @param {string} input - Prompt contents
 * @returns {string|undefined} Why the session must stay for now
 */
const unsentText = (driver, input) => {
  const { guard } = driver.runtime;
  if (!replayable(guard, input)) {
    return DRAFT;
  }
  driver.unsent = guard.outstanding?.messageKey ?? null;
  return undefined;
};

/**
 * What a new session would lose. Unlike a wake, the change can go ahead on a
 * sign-in screen or a usage limit, which another account clears.
 * @param {Orchestrator['tmuxDriver']} driver - Active session
 * @param {Session} session - Running provider
 * @returns {Promise<string|undefined>} Why the session must stay for now
 */
const promptBlocker = async (driver, session) => {
  driver.unsent = null;
  const { hints, text, view } = await captureSessionView(driver, session);

  // A CLI signed out beside its live prompt can still hold a draft.
  if (view.screen && !view.ready) {
    const login =
      view.screen === 'login' && !unconfirmedLogin(driver, view, text, hints);
    return login ? undefined : UNREADABLE;
  }
  if (limitMenu(view.prompt)) {
    return undefined;
  }
  // The guard has yet to record that a message was answered. Without that, the
  // new session would get it again.
  const input = promptInput(text, hints);
  // A queued message that left the box is not yet recorded as delivered.
  if (view.busy || driver.pendingTurn || (driver.watched && input === '')) {
    return 'agent busy';
  }
  if (view.dialog || view.prompt) {
    return 'dialog or selection open';
  }
  if (input) {
    return unsentText(driver, input);
  }
  return view.ready && input === '' ? undefined : UNREADABLE;
};

/**
 * End the old session once a second look agrees that its prompt holds
 * nothing. The transcripts are read first, so nothing slow runs between that
 * look and the end.
 * @param {Orchestrator} controller - Active instance
 * @param {Session | null} session - What it runs on, unknown for an ended pane
 * @param {TmuxProbe | {state:'headless'}} current - What runs now
 * @returns {Promise<string|undefined>} Why the session was kept
 */
export const endSession = async (controller, session, current) => {
  if (!session || current.state !== 'present' || current.pane.dead) {
    await controller.stopCurrent();
    return undefined;
  }
  const { tmuxDriver, runtime } = controller;
  try {
    const first = await promptBlocker(tmuxDriver, session);
    if (first) {
      return first;
    }
    await tmuxDriver.usage.collect();
    // A redraw can briefly show the old empty box.
    await tmuxDriver.sleep(REDRAW_MS);
    const second = await promptBlocker(tmuxDriver, session);
    if (second) {
      return second;
    }
  } catch {
    return UNREADABLE;
  }
  await tmuxDriver.tmux.killSession();
  // Still in the box, so it was never submitted: the next session may get it.
  if (tmuxDriver.unsent) {
    await releaseMessage(runtime, tmuxDriver.unsent);
    delete runtime.guard.outstanding;
  }
  tmuxDriver.watched = null;
  tmuxDriver.usage.clear();
  runtime.session = null;
  return undefined;
};

/**
 * Unsent text can hold the change for days, and a usage limit pauses the
 * guard's own reminders.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {OrchestratorRuntime['draftWait']} previous - The wait so far
 */
const reportDraft = async (runtime, previous) => {
  const now = runtime.clock.now();
  const wait = previous ?? { since: now, alerted: false };
  runtime.draftWait = wait;
  if (wait.alerted || now - wait.since < ACCOUNT_WAIT_ALERT_MS) {
    return;
  }
  wait.alerted = true;
  await runtime.raise({
    type: 'alert',
    kind: 'orchestrator.account_waiting',
    level: 'warn',
    text: 'The orchestrator cannot change accounts while its prompt holds unsent text. Attach to send or clear it (vespiary orchestrator attach).',
  });
};

/**
 * Keep the old session, and show in the status why.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {string} blocker - What holds the change
 * @param {OrchestratorRuntime['draftWait']} draftWait - The wait so far
 */
export const reportBlocker = async (runtime, blocker, draftWait) => {
  runtime.lastError = WAITING + blocker;
  if (blocker === DRAFT) {
    await reportDraft(runtime, draftWait);
  }
};

/**
 * Move to the account the settings now select, unless text in the live prompt
 * would die with the session.
 * @param {Orchestrator} controller - Active instance
 * @param {Settings['orchestrator']} settings - Policy
 * @param {object} change - The change
 * @param {Session | null} change.session - What it runs on
 * @param {TmuxProbe | {state:'headless'}} change.current - What runs now
 * @param {OrchestratorRuntime['draftWait']} change.draftWait - The wait so far
 * @returns {Promise<boolean>} Whether the guard may go on with the old session
 */
export const changeAccount = async (
  controller,
  settings,
  { session, current, draftWait }
) => {
  const { runtime } = controller;
  const blocker = await endSession(controller, session, current);
  if (blocker) {
    await reportBlocker(runtime, blocker, draftWait);
    // The guard still reports dialogs and never types over a draft.
    return true;
  }
  if (runtime.session) {
    return false;
  }
  const runnable = await providerReady(runtime, settings);
  if (runnable) {
    await endPause(runtime);
    await controller.launch('account changed');
  }
  return false;
};
