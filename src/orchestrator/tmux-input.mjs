import { conflict } from '#core/errors.mjs';

import { matchesTurn } from './composer.mjs';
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
  const owned = guard.outstanding;
  if (owned && input !== null) {
    if (owned.provisional && matchesTurn(input, owned.input)) {
      guard.outstanding = { kind: owned.kind, input };
    } else if (input !== owned.input) {
      delete guard.outstanding;
    }
  }
  return input;
};

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider patterns
 * @param {boolean} usageRetry - May type over a previous limit notice
 */
const reader = (driver, hints, usageRetry) => {
  const { runtime, tmux } = driver;
  // The store check yields, as does the final capture. Fence the actual
  // keypress synchronously so neither an edit nor a new term slips through.
  const epoch = runtime.ctx.leaderEpoch();
  /** Is this still the term in which the submission began? */
  const leading = () =>
    runtime.active &&
    runtime.ctx.isLeader() &&
    runtime.ctx.leaderEpoch() === epoch;
  /**
   * @param {string} [before] - Previous display when waiting for the first echo
   */
  const capture = async before => {
    let pane = await captureInput(tmux, hints);
    // A redraw can stop at an old prompt in scrollback or repaint the old
    // empty box. Neither shows what happened to the text we just sent.
    if (
      before?.startsWith(pane.trimEnd()) &&
      runtime.guard.outstanding?.provisional
    ) {
      await driver.sleep(driver.typeDelayMs);
      pane = await captureInput(tmux, hints);
    }
    observeInput(runtime.guard, pane);
    return pane;
  };
  /** @param {string} pane - Captured terminal */
  const classify = pane => classifyPane(pane, hints, runtime.clock.now());
  /** @param {ReturnType<typeof classify>} view - Controls after Enter */
  const refused = view =>
    view.dialog || view.screen || view.prompt || (!usageRetry && view.limited);
  /** @param {ReturnType<typeof classify>} view - Current controls */
  const blocked = view =>
    blocksTyping(view) || (!usageRetry && view.limited !== null);
  /** @param {string} pane - Captured terminal */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocked(view) && emptyPrompt(pane);
  };
  /**
   * @param {string} pane - Snapshot
   * @param {string} input - Expected composer
   */
  const unchanged = (pane, input) =>
    !blocked(classify(pane)) && promptInput(pane) === input;
  return {
    runtime,
    tmux,
    capture,
    refused,
    classify,
    idle,
    unchanged,
    hints,
    driver,
    leading,
    blocked,
    usageRetry,
  };
};

/** @typedef {ReturnType<typeof reader>} Reader */

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @param {Wake} [wake] - Automatic message to track
 * @returns {Promise<{before:string,input:string,chip:string}|null>} Verified rendering and pre-typing snapshot
 */
const typeText = async (
  { runtime, tmux, driver, capture, classify, blocked, idle, leading },
  text,
  wake
) => {
  const paste = text.includes('\n') || text.length > MAX_TYPED_LINE;

  const verified = await runtime.stillLeader('typing into the orchestrator');
  if (!verified) {
    return null;
  }
  const before = await capture();
  if (!idle(before) || !leading()) {
    return null;
  }
  if (paste) {
    await tmux.pasteText(text, leading);
    if (!leading()) {
      return null;
    }
  } else {
    await tmux.sendLine(text);
  }
  // A redraw can hide the first echo. Until we see the rendering, only
  // the literal automatic text can be ours, never an arbitrary paste chip.
  if (wake) {
    runtime.guard.outstanding = {
      kind: wake.kind,
      input: text,
      provisional: true,
    };
  }
  await driver.sleep(driver.typeDelayMs);
  const pasted = await capture(before);
  const input = promptInput(pasted) ?? '';
  const chip = paste && pasteChip(input) ? input : '';
  if (blocked(classify(pasted)) || (!chip && !typedLine(pasted, text))) {
    return null;
  }

  if (wake) {
    runtime.guard.outstanding = { kind: wake.kind, input };
  }
  return { before, input, chip };
};

/**
 * A history echo can precede a usage refusal. Check the same turn again
 * after the provider has had time to render its response. A recalled input
 * also ends the attempt without another Enter.
 * @param {Reader} pane - Terminal
 * @param {(snapshot: string) => boolean} recorded - New matching history turn
 * @param {string} input - Exact submitted composer
 */
const accepted = async (
  { hints, usageRetry, driver, capture, classify, refused },
  recorded,
  input
) => {
  if (!hints.limited.length || usageRetry) {
    return true;
  }
  await driver.sleep(driver.typeDelayMs);
  const settled = await capture().catch(() => null);
  if (settled === null) {
    return false;
  }
  return (
    !refused(classify(settled)) &&
    (recorded(settled) || promptInput(settled) === input)
  );
};

/**
 * @param {Reader} pane - Terminal
 * @param {{before:string,text:string,chip:string,input:string}} input - Expected submission
 * @returns {Promise<{sent:boolean,after:string|null}>} Evidence or latest safe snapshot
 */
const confirmation = async (pane, { before, text, chip, input }) => {
  const { capture, classify, driver, runtime, hints, leading, refused } = pane;
  /** @param {string} snapshot - Display after Enter */
  const recorded = snapshot =>
    submittedLine(before, snapshot, text, hints) ||
    Boolean(chip && submittedLine(before, snapshot, chip, hints));
  let after = null;
  for (const delayed of [false, true]) {
    if (delayed) {
      await driver.sleep(driver.typeDelayMs);
    }
    after = await capture().catch(() => null);
    if (after === null) {
      continue;
    }
    if (refused(classify(after))) {
      return { sent: false, after: null };
    }
    if (recorded(after)) {
      const settled = await accepted(pane, recorded, input);
      if (!settled) {
        return { sent: false, after: null };
      }
      const confirmed = await runtime.stillLeader(
        'recording orchestrator delivery'
      );
      if (!confirmed || !leading()) {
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
  { runtime, tmux, capture, unchanged, idle, driver, leading },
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
    const verified = await runtime.stillLeader('clearing a stuck nudge');
    if (!verified) {
      return false;
    }
    const current = await capture();
    if (!safe(current) || !leading()) {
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
const pressEnter = async (
  { runtime, capture, unchanged, tmux, leading },
  input
) => {
  const verified = await runtime.stillLeader('submitting orchestrator input');
  if (!verified) {
    return false;
  }
  const current = await capture();
  if (!unchanged(current, input) || !leading()) {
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
  const pane = reader(driver, hints, wake?.kind === 'usage');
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
