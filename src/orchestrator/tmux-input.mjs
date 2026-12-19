import { conflict } from '#core/errors.mjs';

import { MAX_TYPED_LINE } from './constants.mjs';
import { markTyped } from './guard.mjs';
import {
  blocksTyping,
  captureInput,
  classifyPane,
  emptyPrompt,
  paneSignature,
  pasteChip,
  promptInput,
  submittedLine,
  typedLine,
} from './pane.mjs';

/** @import { TmuxDriver } from './tmux-driver.mjs' */
/** @import { PaneHints } from '#providers/types.d.ts' */

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {string} line - Manual nudge
 */
export const typeNudge = async (driver, line) => {
  const alive = await driver.tmux.hasSession();
  if (!alive) {
    throw conflict('the orchestrator session is not running');
  }
  const typed = await driver.typeLine(line);
  if (typed !== 'sent') {
    throw conflict(
      typed === 'uncertain'
        ? 'Delivery uncertain. Check the orchestrator pane before retrying.'
        : 'the prompt is busy or nonempty, a dialog is open, or a sign-in or setup screen is visible (vespiary orchestrator attach)'
    );
  }
};

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider patterns
 */
const reader = (driver, hints) => {
  const { runtime, tmux } = driver;
  /** Read the current display including scrollback. */
  const capture = () => captureInput(tmux, hints);
  /** @param {string} pane - Captured terminal */
  const classify = pane => classifyPane(pane, hints, runtime.clock.now());
  /** @param {string} pane - Captured terminal */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocksTyping(view) && emptyPrompt(pane);
  };
  return { runtime, tmux, capture, classify, idle, hints, driver };
};

/** @typedef {ReturnType<typeof reader>} Reader */

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @returns {Promise<string|null>} The paste chip, empty for literal input, null on failure
 */
const typeText = async ({ runtime, tmux, driver, capture, classify }, text) => {
  const paste = text.includes('\n') || text.length > MAX_TYPED_LINE;

  const leading = await runtime.stillLeader('typing into the orchestrator');
  if (!leading) {
    return null;
  }
  if (paste) {
    await tmux.pasteText(text);
  } else {
    await tmux.sendLine(text);
  }
  await driver.sleep(driver.typeDelayMs);
  const pasted = await capture();
  const input = promptInput(pasted) ?? '';
  const chip = paste && pasteChip(input) ? input : '';
  if (blocksTyping(classify(pasted)) || (!chip && !typedLine(pasted, text))) {
    return null;
  }

  return chip;
};

/**
 * @param {Reader} pane - Terminal
 * @param {{before:string,text:string,chip:string}} input - Expected submission
 * @returns {Promise<{sent:boolean,after:string|null}>} Evidence or latest safe snapshot
 */
const confirmation = async (
  { capture, classify, driver, runtime, hints },
  { before, text, chip }
) => {
  let after = null;
  for (const delayed of [false, true]) {
    if (delayed) {
      await driver.sleep(driver.typeDelayMs);
    }
    after = await capture().catch(() => null);
    if (after === null) {
      continue;
    }
    const view = classify(after);
    if (view.dialog || view.screen || view.prompt) {
      return { sent: false, after: null };
    }
    if (
      view.busy ||
      submittedLine(before, after, text, hints) ||
      (chip && submittedLine(before, after, chip, hints))
    ) {
      const confirmed = await runtime.stillLeader(
        'recording orchestrator delivery'
      );
      if (!confirmed) {
        return { sent: false, after: null };
      }
      runtime.guard = markTyped(runtime.guard, paneSignature(after));
      if (text.startsWith('Resume your loop: ')) {
        runtime.guard.lastSubmitted = paneSignature(text);
      }
      return { sent: true, after };
    }
  }

  return { sent: false, after };
};

/**
 * @param {Reader} reader - Terminal
 * @param {string} [recover] - Exact input being recovered
 * @returns {Promise<string|null>} Last verified empty snapshot
 */
const prepare = async (
  { runtime, tmux, capture, classify, idle, driver },
  recover
) => {
  /** @param {string} pane - Captured terminal */
  const safe = pane =>
    recover
      ? !blocksTyping(classify(pane)) && promptInput(pane) === recover
      : idle(pane);

  const first = await capture();
  if (!safe(first)) {
    return null;
  }
  await driver.sleep(500);
  let before = await capture();
  if (!safe(before)) {
    return null;
  }
  if (recover) {
    const leading = await runtime.stillLeader('clearing a stuck nudge');
    if (!leading) {
      return null;
    }
    await tmux.sendKeys('C-u');
    await driver.sleep(driver.typeDelayMs);
    before = await capture();
    if (!idle(before)) {
      return null;
    }
  }

  return before;
};

/**
 * Check the complete box twice before changing it, and again before each
 * Enter. A redraw can hide the input without the CLI taking a turn.
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @param {string} [recover] - Exact input being recovered
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (driver, hints, text, recover) => {
  const pane = reader(driver, hints);
  const { runtime, tmux, idle } = pane;
  const before = await prepare(pane, recover);
  if (before === null) {
    return 'deferred';
  }
  const wake = text.startsWith('Resume your loop: ');
  if (wake) {
    delete runtime.guard.lastSubmitted;
  }
  let type = true;
  let chip = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (type) {
      const result = await typeText(pane, text);
      if (result === null) {
        return 'uncertain';
      }
      chip = result;
    }
    const leading = await runtime.stillLeader('submitting orchestrator input');
    if (!leading) {
      return 'uncertain';
    }
    await tmux.sendKeys('Enter');
    const { sent, after } = await confirmation(pane, { before, text, chip });
    if (sent) {
      return 'sent';
    }
    if (!wake || after === null) {
      return 'uncertain';
    }
    type = !recover && idle(after) && after === before;
    if (!type && !typedLine(after, text)) {
      return 'uncertain';
    }
  }
  runtime.guard.submission ??= {
    since: runtime.clock.now(),
    attempted: false,
    alerted: false,
    empty: type,
  };
  return 'uncertain';
};
