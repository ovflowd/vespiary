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

/** @import { GuardState, Wake } from './types.d.ts' */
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
 * A redraw is inconclusive. Any visible edit or empty box ends ownership,
 * even if someone recalls the original text later.
 * @param {GuardState} guard - Current session
 * @param {string} pane - Captured terminal
 */
export const observeInput = (guard, pane) => {
  const input = promptInput(pane);
  if (input !== null && input !== guard.outstanding?.input) {
    delete guard.outstanding;
  }
  return input;
};

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider patterns
 */
const reader = (driver, hints) => {
  const { runtime, tmux } = driver;
  /** Read the current display including scrollback. */
  const capture = async () => {
    const pane = await captureInput(tmux, hints);
    observeInput(runtime.guard, pane);
    return pane;
  };
  /** @param {string} pane - Captured terminal */
  const classify = pane => classifyPane(pane, hints, runtime.clock.now());
  /** @param {string} pane - Captured terminal */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocksTyping(view) && emptyPrompt(pane);
  };
  /**
   * @param {string} pane - Snapshot
   * @param {string} input - Expected composer
   */
  const unchanged = (pane, input) =>
    !blocksTyping(classify(pane)) && promptInput(pane) === input;
  return { runtime, tmux, capture, classify, idle, unchanged, hints, driver };
};

/** @typedef {ReturnType<typeof reader>} Reader */

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @param {Wake} [wake] - Automatic message to track
 * @returns {Promise<{before:string,input:string,chip:string}|null>} Verified rendering and pre-typing snapshot
 */
const typeText = async (
  { runtime, tmux, driver, capture, classify, idle },
  text,
  wake
) => {
  const paste = text.includes('\n') || text.length > MAX_TYPED_LINE;

  const leading = await runtime.stillLeader('typing into the orchestrator');
  if (!leading) {
    return null;
  }
  const before = await capture();
  if (!idle(before)) {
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

  if (wake) {
    runtime.guard.outstanding = { kind: wake.kind, input };
  }
  return { before, input, chip };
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
      delete runtime.guard.outstanding;
      return { sent: true, after };
    }
  }

  return { sent: false, after };
};

/**
 * @param {Reader} reader - Terminal
 * @param {string} [recover] - Exact input being recovered
 * @returns {Promise<boolean>} Whether the box is ready for typing
 */
const prepare = async (
  { runtime, tmux, capture, unchanged, idle, driver },
  recover
) => {
  /** @param {string} pane - Captured terminal */
  const safe = pane =>
    recover
      ? runtime.guard.outstanding?.input === recover && unchanged(pane, recover)
      : idle(pane);

  const first = await capture();
  if (!safe(first)) {
    return false;
  }
  await driver.sleep(500);
  const before = await capture();
  if (!safe(before)) {
    return false;
  }
  if (recover) {
    const leading = await runtime.stillLeader('clearing a stuck nudge');
    if (!leading) {
      return false;
    }
    const current = await capture();
    if (!safe(current)) {
      return false;
    }
    await tmux.sendKeys('C-u');
    await driver.sleep(driver.typeDelayMs);
    const cleared = await capture();
    return idle(cleared);
  }

  return true;
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} input - Exact verified contents, including paste chips
 */
const pressEnter = async ({ runtime, capture, unchanged, tmux }, input) => {
  const leading = await runtime.stillLeader('submitting orchestrator input');
  if (!leading) {
    return false;
  }
  const current = await capture();
  if (!unchanged(current, input)) {
    return false;
  }
  await tmux.sendKeys('Enter');
  return true;
};

/**
 * Check the complete box twice before changing it, and again before each
 * Enter. A redraw can hide the input without the CLI taking a turn.
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @param {Wake} [wake] - Only automatic messages may be retried
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (driver, hints, text, wake) => {
  const pane = reader(driver, hints);
  const { runtime, unchanged } = pane;
  const prepared = await prepare(pane, wake?.recover);
  if (!prepared) {
    return 'deferred';
  }
  let typed = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!typed) {
      typed = await typeText(pane, text, wake);
      if (!typed) {
        return 'uncertain';
      }
    }
    const pressed = await pressEnter(pane, typed.input);
    if (!pressed) {
      return 'uncertain';
    }
    const { sent, after } = await confirmation(pane, { ...typed, text });
    if (sent) {
      return 'sent';
    }
    if (!wake || after === null) {
      return 'uncertain';
    }
    if (after === typed.before) {
      typed = null;
    } else if (!unchanged(after, typed.input) || !runtime.guard.outstanding) {
      return 'uncertain';
    }
  }
  runtime.guard.submission ??= {
    since: runtime.clock.now(),
    attempted: false,
    alerted: false,
    empty: !typed,
  };
  return 'uncertain';
};
