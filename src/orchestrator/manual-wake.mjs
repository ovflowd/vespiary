import { conflict } from '#core/errors.mjs';

import { adminLine, nudgeLine } from './messages.mjs';
import { classifyPane } from './pane-input.mjs';
import { queueMessage } from './wake-events.mjs';

/** @import { PendingWork } from './types.d.ts' */
/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { TmuxDriver } from './tmux/driver.mjs' */

/**
 * Whether only a running turn keeps the prompt from taking input. A dialog, a
 * sign-in screen or a draft needs a person, so those are refused instead.
 *
 * @param {TmuxDriver} driver - Interactive session
 * @returns {Promise<boolean>} True while the agent works
 */
const agentWorking = async driver => {
  if (driver.pendingTurn || driver.retryTurn) {
    return true;
  }
  const { session } = driver.runtime;
  if (!session) {
    return false;
  }
  const hints = driver.runtime.getProvider(session.provider).paneHints;
  const pane = await driver.captureInput(hints);
  const view = classifyPane(pane, hints);

  return view.busy && !view.dialog && view.screen === null;
};

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {string} line - Manual nudge
 * @param {PendingWork['requests']} requests - Delivered queue
 * @param {() => Promise<void>} onReply - Record a successful nudge
 * @returns {Promise<boolean>} False when nothing was typed because the agent is
 * working, so the caller can deliver it later
 */
const typeNudge = async (driver, line, requests, onReply) => {
  const alive = await driver.tmux.hasSession();
  if (!alive) {
    throw conflict('the orchestrator session is not running');
  }
  const typed = await driver.typeLine(line, {
    kind: 'direct',
    requests,
    onReply,
  });
  if (typed === 'uncertain') {
    const leading = await driver.runtime.stillLeader(
      'reporting a manual nudge'
    );
    if (leading) {
      await driver.runtime.raise({
        type: 'alert',
        kind: 'orchestrator.nudge_pending',
        level: 'warn',
        text: 'Manual nudge delivery is uncertain. Check the orchestrator pane before retrying.',
      });
    }
    throw conflict(
      'Delivery uncertain. Check the orchestrator pane before retrying.'
    );
  }
  if (typed !== 'sent') {
    const working = await agentWorking(driver);
    if (working) {
      return false;
    }
    throw conflict(
      'the prompt is busy or nonempty, a dialog is open, or a sign-in or setup screen is visible (vespiary orchestrator attach)'
    );
  }
  await onReply();

  return true;
};

/** Deliver an owner's nudge, or queue it behind a busy turn.
 * @param {TmuxDriver} tmux - Interactive driver
 * @param {HeadlessDriver} headless - Headless driver
 * @param {{ by: string, text?: string }} options - Owner's optional message
 * @returns {Promise<string|false>} Queue identifier when deferred
 */
export const manualWake = async (tmux, headless, { by, text }) => {
  const { runtime } = tmux;
  const pending = await runtime.gatherPending();
  const line = nudgeLine({ by, text }, pending);
  const reason = text ? 'message' : 'manual';
  /** Keep the line for the next moment it can be typed.
   * @returns {Promise<string>} Queue identifier */
  const queued = () =>
    queueMessage(runtime, {
      line: text ? adminLine(by, text) : line,
      by,
      reason,
    });
  if (runtime.session?.mode === 'headless') {
    await queued();
    headless.wake();
    return false;
  }
  const typed = await typeNudge(tmux, line, pending.requests, async () => {
    runtime.guard.lastNudgeAt = runtime.clock.now();
    await runtime.logNudge({ reason, by });
  });
  if (typed) {
    return false;
  }
  return queued();
};
