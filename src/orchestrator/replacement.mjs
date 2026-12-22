import { CLAUDE_LIMIT_MENU } from '#providers/claude/constants.mjs';

import { ACCOUNT_WAIT_ALERT_MS, LIVE_LINES, REDRAW_MS } from './constants.mjs';
import { classifyPane, promptInput } from './pane.mjs';
import { providerReady } from './setup.mjs';

/** @import { Orchestrator } from './controller.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { GuardState, PaneView, Session, TmuxProbe } from './types.d.ts' */

export const WAITING = 'Account change is waiting: ';

const DRAFT = 'draft in prompt';

const UNREADABLE = 'no readable prompt';

/** A choice of the menu a CLI opens on a usage limit. */
const LIMIT_CHOICE = /\bwait for limit to reset\b/iu;

/**
 * The menu holds neither a draft nor an approval. Its options are those of
 * the menu that is open, so one quoted above another dialog does not count.
 * @param {PaneView['prompt']} prompt - Open menu
 */
const limitMenu = prompt =>
  prompt?.id === CLAUDE_LIMIT_MENU &&
  prompt.options.some(option => LIMIT_CHOICE.test(option));

/**
 * Codex replaces its composer with a sign-in screen, whose own `›` only marks
 * a numbered option. A composer still in view means a reply quotes the screen.
 * @param {string} text - Captured terminal
 * @param {PaneHints} hints - Provider markers
 */
const quotedScreen = (text, hints) =>
  hints.composer === 'codex' &&
  text
    .trimEnd()
    .split('\n')
    .slice(-LIVE_LINES)
    .some(line => /^›\s+(?!\d+\.\s)\S/u.test(line));

/**
 * An automatic wake left in the prompt is still queued, or rebuilt from its
 * work, for the next session. A person's direct message exists only there.
 * @param {GuardState} guard - Active session
 * @param {string} input - Prompt contents
 */
const replayable = ({ outstanding }, input) =>
  outstanding?.input === input &&
  !outstanding.provisional &&
  (outstanding.kind !== 'direct' || outstanding.obsolete === true);

/**
 * What a new session would lose. Unlike a wake, the change can go ahead on a
 * sign-in screen or a usage limit, which another account clears.
 * @param {Orchestrator['tmuxDriver']} driver - Active session
 * @param {Session} session - Running provider
 * @returns {Promise<string|undefined>} Why the session must stay for now
 */
const promptBlocker = async (driver, session) => {
  const { runtime } = driver;
  const hints = runtime.getProvider(session.provider).paneHints;
  const text = await driver.captureInput(hints);
  const view = classifyPane(text, hints, runtime.clock.now());
  // A CLI signed out beside its live prompt can still hold a draft.
  if (view.screen && !view.ready) {
    return quotedScreen(text, hints) ? UNREADABLE : undefined;
  }
  if (limitMenu(view.prompt)) {
    return undefined;
  }
  if (view.busy) {
    return 'agent busy';
  }
  if (view.dialog || view.prompt) {
    return 'dialog or selection open';
  }
  const input = promptInput(text, hints);
  if (input) {
    return replayable(runtime.guard, input) ? undefined : DRAFT;
  }
  return view.ready && input === '' ? undefined : UNREADABLE;
};

/**
 * End the old session once a second look agrees that its prompt holds
 * nothing. The transcripts are read first, so nothing slow runs between that
 * look and the end.
 * @param {Orchestrator} controller - Active instance
 * @param {Session} session - What it runs on
 * @param {TmuxProbe | {state:'headless'}} current - What runs now
 * @returns {Promise<string|undefined>} Why the session was kept
 */
const endSession = async (controller, session, current) => {
  if (current.state !== 'present' || current.pane.dead) {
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
 * Move to the account the settings now select, unless text in the live prompt
 * would die with the session.
 * @param {Orchestrator} controller - Active instance
 * @param {Settings['orchestrator']} settings - Policy
 * @param {object} change - The change
 * @param {Session} change.session - What it runs on
 * @param {TmuxProbe | {state:'headless'}} change.current - What runs now
 * @param {() => Promise<void>} change.launch - Start a fresh session
 * @param {OrchestratorRuntime['draftWait']} change.draftWait - The wait so far
 * @returns {Promise<boolean>} Whether the guard may go on with the old session
 */
export const changeAccount = async (
  controller,
  settings,
  { session, current, launch, draftWait }
) => {
  const { runtime } = controller;
  const blocker = await endSession(controller, session, current);
  if (blocker) {
    runtime.lastError = WAITING + blocker;
    if (blocker === DRAFT) {
      await reportDraft(runtime, draftWait);
    }
    // The guard still reports dialogs and never types over a draft.
    return true;
  }
  if (runtime.session) {
    return false;
  }
  runtime.guard.usageLimit = null;
  const runnable = await providerReady(runtime, settings);
  if (runnable) {
    await launch();
  }
  return false;
};
