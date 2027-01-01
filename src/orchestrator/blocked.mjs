/**
 * An orchestrator that cannot be woken for a few minutes says so, with why and
 * what to do, whatever the cause. The alert ends by itself.
 */

import {
  clientIdle,
  isTyping,
  MAX_TRIES,
  recoverLeftover,
  requeue,
} from './leftover.mjs';
import { leftoverOf } from './own-text.mjs';
import { paneSignature } from './pane-capture.mjs';
import { promptInput } from './pane-input.mjs';
import { endAlerts } from './start-backoff.mjs';

/** @import { TmuxDriver } from './tmux/driver.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Seen } from './leftover-types.d.ts' */
/** @import { GuardAction, PaneView } from './types.d.ts' */

export const BLOCKED_ALERT_MS = 5 * 60_000;
export const BLOCKED_RESTART_MS = 15 * 60_000;

const KIND = 'orchestrator.blocked';

const ATTACH = 'Attach (vespiary orchestrator attach)';
const RESTART = 'or restart it (vespiary orchestrator restart)';

/** Why, and what to do about it. */
const ADVICE = {
  own: `text Vespiary typed stays in its prompt, and sending or deleting it has not worked. With no terminal attached Vespiary restarts it, keeping the conversation. ${ATTACH} ${RESTART}.`,
  draft: `its prompt holds unsent text that Vespiary cannot prove it typed, so it is left alone. ${ATTACH} and send or delete it.`,
  dialog: `a confirmation dialog is open, which Vespiary never answers. ${ATTACH} and answer it.`,
  unconfirmed: `a message it was sent is not confirmed. ${ATTACH} to check that it arrived, ${RESTART}.`,
  stalled: `it looks busy, but neither its screen nor its token use changes. ${ATTACH} to check it, ${RESTART}.`,
  unreadable: `Vespiary finds no input prompt on its screen. ${ATTACH} to see what it shows, ${RESTART}.`,
};

/**
 * A working CLI redraws its spinner; a hung one shows the same screen.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {Seen} seen - The pane
 * @returns {boolean} Whether a busy pane has not changed since the last pass
 */
const stalled = ({ guard }, { view, text, activity }) => {
  if (!view.busy) {
    delete guard.busySignature;
    return false;
  }
  const signature = paneSignature(text);
  const same = !activity && guard.busySignature === signature;
  guard.busySignature = signature;
  return same;
};

/**
 * Sign-in and setup screens, select prompts and usage limits have alerts of
 * their own.
 * @param {TmuxDriver} driver - Active session
 * @param {Seen} seen - The pane
 * @returns {Exclude<keyof typeof ADVICE, 'own'> | null} What keeps wakes out
 */
const reasonOf = (driver, seen) => {
  const { view, input } = seen;
  const hung = stalled(driver.runtime, seen);
  if (view.screen || view.limited || view.prompt) {
    return null;
  }
  if (view.busy) {
    return hung ? 'stalled' : null;
  }
  if (view.dialog) {
    return 'dialog';
  }
  if (driver.pendingTurn) {
    return 'unconfirmed';
  }
  if (input) {
    return 'draft';
  }
  return view.ready && input === '' ? null : 'unreadable';
};

/** @param {OrchestratorRuntime} runtime - No longer blocked */
const endBlocked = async runtime => {
  delete runtime.guard.blocked;
  await endAlerts(runtime, KIND, 'Orchestrator no longer blocked');
};

/**
 * A restart costs only the text in the box, so it is the last resort for text
 * that is ours, with no terminal attached to lose anything else and no tokens
 * spent, as background agents would.
 * @param {TmuxDriver} driver - Active session
 * @param {number} blockedMs - How long it has been blocked
 * @returns {Promise<GuardAction | null>} The restart, if it is safe and due
 */
const lastResort = async (driver, blockedMs) => {
  const { runtime, tmux } = driver;
  const { guard } = runtime;
  const { typed } = guard;
  const tries = guard.leftover?.tries ?? 0;
  if (!typed || blockedMs < BLOCKED_RESTART_MS || tries < MAX_TRIES) {
    return null;
  }
  const idle = await clientIdle(tmux);
  const settings = await runtime.orchestratorSettings();
  const now = runtime.clock.now();
  const gap = settings.guard.restartMinIntervalSec * 1000;
  const spent = guard.blocked?.activeAt ?? 0;
  const working = now - spent < BLOCKED_RESTART_MS;
  if (idle !== null || working || now - guard.lastRestartAt < gap) {
    return null;
  }
  await requeue(driver, typed);
  delete guard.typed;
  guard.lastRestartAt = now;
  return { type: 'restart', reason: 'text it could not send or delete' };
};

/**
 * @param {TmuxDriver} driver - Active session
 * @param {Seen} seen - The pane
 * @returns {Promise<GuardAction | null>} A restart, as a last resort
 */
const watchBlocked = async (driver, seen) => {
  const { runtime } = driver;
  const reason = reasonOf(driver, seen);
  if (!reason) {
    if (runtime.guard.blocked) {
      await endBlocked(runtime);
    }
    return null;
  }
  const now = runtime.clock.now();
  const blocked = (runtime.guard.blocked ??= { since: now, alerted: false });
  const blockedMs = now - blocked.since;
  if (seen.activity) {
    blocked.activeAt = now;
  }
  if (blockedMs < BLOCKED_ALERT_MS) {
    return null;
  }
  const idle = await clientIdle(driver.tmux);
  if (isTyping(idle)) {
    return null;
  }
  const { typed } = runtime.guard;
  const own = Boolean(
    reason === 'draft' && typed && leftoverOf(seen.input ?? '', typed)
  );
  if (!blocked.alerted) {
    blocked.alerted = true;
    const why = ADVICE[own ? 'own' : reason];
    await runtime.alert(
      KIND,
      'warn',
      `Orchestrator ${runtime.id} has been blocked for ${Math.round(blockedMs / 60_000)} min: ${why}`
    );
  }
  return own ? lastResort(driver, blockedMs) : null;
};

/**
 * One pass over a live session: recover our own unsent text, then report what
 * still keeps it blocked.
 * @param {TmuxDriver} driver - Active session
 * @param {string} provider - What runs in the pane
 * @param {object} observed - This pass
 * @param {PaneView} observed.view - What it shows
 * @param {string} observed.text - The captured pane
 * @param {boolean} observed.activity - It spent tokens since the last pass
 * @returns {Promise<GuardAction | null>} A restart, as a last resort
 */
export const unstick = async (driver, provider, { view, text, activity }) => {
  const hints = driver.runtime.getProvider(provider).paneHints;
  const input = promptInput(text, hints);
  const seen = { hints, view, text, input, activity };
  await recoverLeftover(driver, seen);
  return watchBlocked(driver, seen);
};
