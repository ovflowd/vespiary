import { MAX_TYPED_LINE, PANE_LINES } from './constants.mjs';
import { markTyped } from './guard.mjs';
import {
  blocksTyping,
  classifyPane,
  emptyPrompt,
  paneSignature,
  submittedLine,
} from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { PaneHints } from '#providers/types.d.ts' */

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (driver, hints, text) => {
  /** @param {string} pane - Captured terminal */
  const classify = pane =>
    classifyPane(pane, hints, driver.runtime.clock.now());
  /** @param {string} pane - Captured terminal */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocksTyping(view) && emptyPrompt(pane);
  };
  /** Read the current display including scrollback. */
  const capture = () => driver.tmux.capture({ lines: PANE_LINES });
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
    // Multiline owner messages require bracketed paste.
    await driver.tmux.pasteText(text);
    await driver.sleep(driver.typeDelayMs);
    const pasted = await capture();
    if (blocksTyping(classify(pasted))) {
      return 'deferred';
    }
    await driver.tmux.sendKeys('Enter');
  } else {
    await driver.tmux.sendLine(text);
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
    !submittedLine(before, after, text, hints)
  ) {
    return 'uncertain';
  }
  driver.runtime.guard = markTyped(driver.runtime.guard, paneSignature(after));
  return 'sent';
};
