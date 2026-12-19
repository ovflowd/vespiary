import {
  captureInput,
  classifyInput,
  confirmedInput,
  ownDraft,
  rememberInput,
} from './composer.mjs';
import { MAX_TYPED_LINE, MESSAGE_ATTEMPTS } from './constants.mjs';
import { markTyped } from './guard.mjs';
import { blocksTyping, emptyPrompt, paneSignature } from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { PaneHints } from '#providers/types.d.ts' */

/**
 * A real dialog can replace or cover the composer during bracketed paste.
 * @param {TmuxDriver} driver - Active session
 * @param {PaneHints} hints - Provider patterns
 * @param {string} text - Message to paste
 * @param {() => Promise<void>} [onRecovery] - Receipt for a delayed Enter
 */
async function pasteInput(driver, hints, text, onRecovery) {
  await driver.tmux.pasteText(text);
  rememberInput(driver, text);
  driver.pendingPaste = { text, attempts: 0, onRecovery };
  await driver.sleep(driver.typeDelayMs);
  const leading = await driver.runtime.stillLeader(
    'submitting an orchestrator paste'
  );
  const pasted = await captureInput(driver);
  if (
    !leading ||
    !driver.runtime.active ||
    !ownDraft(pasted, text) ||
    blocksTyping(classifyInput(driver, pasted, hints))
  ) {
    return false;
  }
  driver.pendingPaste.attempts++;
  return true;
}

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @param {() => Promise<void>} [onRecovery] - Record delivery after a delayed Enter
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (driver, hints, text, onRecovery) => {
  /** @param {string} pane - Captured terminal */
  const classify = pane => classifyInput(driver, pane, hints);
  /** @param {string} pane - Captured terminal */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocksTyping(view) && emptyPrompt(pane);
  };
  /** Read the current display including scrollback. */
  const capture = () => captureInput(driver);
  const first = await capture();
  if (!idle(first)) {
    return 'deferred';
  }
  await driver.sleep(500);
  const leading = await driver.runtime.stillLeader(
    'typing into the orchestrator'
  );
  if (!leading) {
    return 'deferred';
  }
  const before = await capture();
  if (!idle(before)) {
    return 'deferred';
  }
  if (text.includes('\n') || text.length > MAX_TYPED_LINE) {
    const safe = await pasteInput(driver, hints, text, onRecovery);
    if (!safe) {
      return 'deferred';
    }
    await driver.tmux.sendKeys('Enter');
  } else {
    await driver.tmux.sendLine(text);
    rememberInput(driver, text);
  }
  /**
   * After Enter a spinner is expected, but a transient dialog is ambiguous.
   * @param {string} pane - Captured terminal
   */
  const blocked = pane => {
    const view = classify(pane);
    return view.dialog || view.screen !== null || view.prompt !== null;
  };
  const immediate = await capture().catch(() => null);
  await driver.sleep(driver.typeDelayMs);
  const after = await capture().catch(() => null);
  if (
    immediate === null ||
    blocked(immediate) ||
    after === null ||
    blocked(after) ||
    !confirmedInput(before, after, text, hints)
  ) {
    return 'uncertain';
  }
  driver.pendingPaste = null;
  driver.runtime.guard = markTyped(driver.runtime.guard, paneSignature(after));
  return 'sent';
};

/**
 * Retry only Enter, and only while two observations still show our exact
 * draft. A dialog can temporarily cover it or appear below it.
 * @param {TmuxDriver} driver - Active session
 * @param {PaneHints} hints - Provider patterns
 */
export async function recoverPaste(driver, hints) {
  const paste = driver.pendingPaste;
  if (!paste) {
    return false;
  }
  const { text, onRecovery } = paste;
  /** @param {string} pane - Fresh capture */
  const safe = pane =>
    ownDraft(pane, text) && !blocksTyping(classifyInput(driver, pane, hints));
  const first = await captureInput(driver);
  if (!safe(first)) {
    if (emptyPrompt(first)) {
      driver.pendingPaste = null;
    }
    return false;
  }
  await driver.sleep(500);
  const leading = await driver.runtime.stillLeader(
    'finishing an orchestrator paste'
  );
  const before = await captureInput(driver);
  if (!leading || !driver.runtime.active || !safe(before)) {
    return false;
  }
  if (paste.attempts >= MESSAGE_ATTEMPTS) {
    await driver.runtime.alert(
      'orchestrator.message_failed',
      'error',
      'The pasted message is still in the input box after repeated Enter attempts. Check the orchestrator pane.'
    );
    driver.pendingPaste = null;
    return true;
  }
  paste.attempts++;
  await driver.tmux.sendKeys('Enter');
  await driver.sleep(driver.typeDelayMs);
  const after = await captureInput(driver);
  if (confirmedInput(before, after, text, hints)) {
    driver.pendingPaste = null;
    driver.runtime.guard = markTyped(
      driver.runtime.guard,
      paneSignature(after)
    );
    await onRecovery?.();
  }
  return true;
}
