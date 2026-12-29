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
  if (driver.pendingTurn) {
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
 * @param {{ requests: PendingWork['requests'], by: string }} wake - Delivered queue and sender
 * @param {() => Promise<void>} onReply - Record a successful nudge
 * @returns {Promise<boolean>} False when nothing was typed because the agent is
 * working, so the caller can deliver it later
 */
const typeNudge = async (driver, line, { requests, by }, onReply) => {
  const alive = await driver.tmux.hasSession();
  if (!alive) {
    throw conflict('the orchestrator session is not running');
  }
  const typed = await driver.typeLine(line, {
    kind: 'direct',
    requests,
    onReply,
    manual: { by },
  });
  if (typed === 'uncertain') {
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
 * @returns {Promise<{ok:true,queued?:true,receipt?:number}>} The receipt if queued behind a terminal turn
 */
export const manualWake = async (tmux, headless, { by, text }) => {
  const { runtime } = tmux;
  const pending = await runtime.gatherPending();
  const line = nudgeLine({ by, text }, pending);
  const reason = text ? 'message' : 'manual';
  /** Keep the line for the next moment it can be typed.
   * @param {number} [receipt] - Queued terminal nudge reference
   * @returns {Promise<void>} Once stored */
  const queued = receipt =>
    queueMessage(runtime, {
      line: text ? adminLine(by, text) : line,
      by,
      reason,
      receipt,
    });
  if (runtime.session?.mode === 'headless') {
    await queued();
    headless.wake();
    return { ok: true };
  }
  const typed = await typeNudge(
    tmux,
    line,
    { requests: pending.requests, by },
    async () => {
      runtime.guard.lastNudgeAt = runtime.clock.now();
      await runtime.logNudge({ reason, by });
    }
  );
  if (typed) {
    return { ok: true };
  }
  const receipt = await runtime.logQueuedNudge(by);
  await queued(receipt);

  return { ok: true, queued: true, receipt };
};
