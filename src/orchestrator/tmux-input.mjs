import { MAX_TYPED_LINE } from './constants.mjs';
import { markTyped } from './guard.mjs';
import {
  blocksTyping,
  captureInput,
  classifyPane,
  emptyPrompt,
  paneSignature,
  submittedLine,
  typedLine,
  promptInput,
} from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { PaneHints } from '#providers/types.d.ts' */

/**
 * Retry only while the same complete nudge remains in an unblocked box.
 * @param {TmuxDriver} driver - Interactive session
 * @param {object} input - Literal line and pane readers
 * @param {string} input.text - Expected line
 * @param {string} input.before - Empty input before typing
 * @param {PaneHints} input.hints - Provider patterns
 * @param {() => Promise<string>} input.capture - Current pane
 * @param {(pane: string) => import('./types.d.ts').PaneView} input.classify - Provider view
 * @returns {Promise<'sent'|'uncertain'>} Delivery result
 */
const pressEnter = async (
  driver,
  { text, before, hints, capture, classify }
) => {
  /**
   * After Enter a spinner is expected, but a transient dialog is ambiguous.
   * @param {string} pane - Captured terminal
   */
  const blocked = pane => {
    const view = classify(pane);
    return view.dialog || view.screen !== null || view.prompt !== null;
  };
  const wake = text.startsWith('Resume your loop: ');
  for (let attempt = 0; attempt < 3; attempt++) {
    await driver.tmux.sendKeys('Enter');
    const immediate = await capture().catch(() => null);
    await driver.sleep(driver.typeDelayMs);
    const after = await capture().catch(() => null);
    if (
      immediate === null ||
      blocked(immediate) ||
      after === null ||
      blocked(after)
    ) {
      return 'uncertain';
    }
    if (
      submittedLine(before, after, text, hints) ||
      (wake &&
        (emptyPrompt(after) || classify(after).busy) &&
        !typedLine(after, text))
    ) {
      driver.runtime.guard = markTyped(
        driver.runtime.guard,
        paneSignature(after)
      );
      return 'sent';
    }
    if (!wake || blocksTyping(classify(after)) || !typedLine(after, text)) {
      return 'uncertain';
    }
  }
  driver.runtime.guard.submission ??= {
    since: driver.runtime.clock.now(),
    attempted: false,
    alerted: false,
  };
  return 'uncertain';
};

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @param {string} [recover] - Fingerprint of the stuck input
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (driver, hints, text, recover) => {
  /** @param {string} pane - Captured terminal */
  const classify = pane =>
    classifyPane(pane, hints, driver.runtime.clock.now());
  /** @param {string} pane - Captured terminal */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocksTyping(view) && emptyPrompt(pane);
  };
  /** Read the current display including scrollback. */
  const capture = () => captureInput(driver.tmux, hints);
  /** @param {string} pane - Captured terminal */
  const safe = pane =>
    recover
      ? !blocksTyping(classify(pane)) &&
        paneSignature(promptInput(pane) ?? '') === recover
      : idle(pane);
  const first = await capture();
  if (!safe(first)) {
    return 'deferred';
  }
  await driver.sleep(500);
  const leading = await driver.runtime.stillLeader(
    'typing into the orchestrator'
  );
  if (!leading) {
    return 'deferred';
  }
  let before = await capture();
  if (!safe(before)) {
    return 'deferred';
  }
  if (recover) {
    await driver.tmux.sendKeys('C-u');
    await driver.sleep(driver.typeDelayMs);
    before = await capture();
    if (!idle(before)) {
      return 'deferred';
    }
  }
  const paste = text.includes('\n') || text.length > MAX_TYPED_LINE;
  if (paste) {
    await driver.tmux.pasteText(text);
  } else {
    await driver.tmux.sendLine(text);
  }
  await driver.sleep(driver.typeDelayMs);
  const pasted = await capture();
  if (
    blocksTyping(classify(pasted)) ||
    (paste ? !promptInput(pasted) : !typedLine(pasted, text))
  ) {
    return 'uncertain';
  }
  return pressEnter(driver, { text, before, hints, capture, classify });
};
