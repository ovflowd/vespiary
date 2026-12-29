import { unavailable } from '#core/errors.mjs';

import { matchesTurn } from '../composer.mjs';
import { PASTE_WAITS, REDRAW_MS } from '../constants.mjs';
import { unconfirmedLogin } from '../login-screen.mjs';
import { paneSignature } from '../pane-capture.mjs';
import {
  blocksTyping,
  classifyPane,
  emptyPrompt,
  needsPaste,
  pastedEcho,
  pasteChip,
  promptInput,
  typedLine,
} from '../pane-input.mjs';
import { retireInput } from '../wake.mjs';
import { PasteNotSentError } from './client.mjs';
import {
  confirmation,
  followTurn,
  trackMissingEcho,
  trackStuckInput,
} from './receipt.mjs';

/** @import { PanePrompt, TerminalWake, Tmux } from './types.d.ts' */
/** @import { OrchestratorRuntime } from '../runtime.mjs' */
/**
 * @import {
 *   GuardState,
 *   PaneObservation,
 *   PaneView,
 *   PendingWork,
 * } from '../types.d.ts'
 */
/** @import { TmuxDriver } from './driver.mjs' */
/**
 * @import {
 * PaneHints,
 * ProviderAdapter,
 * SetupScreen,
 * UsageLimit,
 * } from '#providers/types.d.ts'
 */

/**
 * Until the first echo an empty box may be a redraw. After the echo,
 * any visible edit or clear ends ownership, even if the text is recalled.
 * @param {GuardState} guard - Current session
 * @param {string} pane - Captured terminal
 * @param {PaneHints} hints - Active provider
 * @returns {string | null}
 * Observed text, or null when the pane does not expose it.
 */
export const observeInput = (guard, pane, hints) => {
  const input = promptInput(pane, hints);
  const owned = guard.outstanding;
  if (owned && input !== null) {
    if (owned.provisional && !input) {
      return input;
    }
    if (
      owned.provisional &&
      (matchesTurn(input, owned.input) || pasteChip(input, owned.input))
    ) {
      guard.outstanding = { ...owned, input, provisional: false };
    } else if (input !== owned.input) {
      delete guard.outstanding;
    }
  }
  return input;
};

/**
 * Update the watcher even when tmux cannot supply the latest rows.
 * @param {TmuxDriver} driver - Active session
 * @param {string} snapshot - Terminal rows, if readable
 */
const observeReceipt = async (driver, snapshot) => {
  if (driver.pendingTurn) {
    const waiting = await driver.pendingTurn(snapshot);
    if (!waiting) {
      driver.pendingTurn = null;
    }
  }
};

/**
 * Advance pending receipts before the guard decides whether the pane can
 * receive a wake.
 * @param {TmuxDriver} driver - Interactive session
 * @param {ProviderAdapter} provider - Active provider
 * @param {boolean} activity - Whether the provider spent tokens
 * @returns {Promise<{ now: number, view: PaneView, text: string, observation: PaneObservation }>} The captured pane and guard inputs
 */
export const readForGuard = async (driver, provider, activity) => {
  const { runtime } = driver;
  const hints = provider.paneHints;
  let text = await driver.captureInput(hints).catch(async error => {
    await observeReceipt(driver, '');
    throw error;
  });
  const now = runtime.clock.now();
  await observeReceipt(driver, text);
  const owned = runtime.guard.outstanding;
  if (owned?.obsolete && !driver.pendingTurn) {
    const pane = reader(driver, hints, false);
    if (pane.observe(text) === owned.input) {
      await prepare(pane, owned.input);
      text = await pane.capture();
    }
  }
  const input = observeInput(runtime.guard, text, hints);
  const { outstanding } = runtime.guard;
  const stuck = outstanding?.kind === 'direct' ? undefined : outstanding?.input;
  const view = classifyPane(text, hints, now);
  return {
    now,
    view,
    text,
    observation: {
      alive: true,
      ready: view.ready,
      stuckInput: input && !driver.pendingTurn ? stuck : undefined,
      draft: Boolean(driver.pendingTurn || (input && !stuck)),
      unreadable: input === null,
      busy: view.busy,
      dialog: view.dialog,
      signature: paneSignature(text),
      limited: view.limited,
      activity,
      screen: view.screen,
      unconfirmed: unconfirmedLogin(driver, view, text, hints),
      prompt: view.prompt && {
        cli: provider.label,
        ...view.prompt,
      },
    },
  };
};

/**
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider patterns
 * @param {boolean} usageRetry - May type over a previous limit notice
 * @returns {{ runtime: OrchestratorRuntime;
 * tmux: Tmux;
 * capture: (before?: string) => Promise<string>;
 * refused: (view: ReturnType<(pane: string) => PaneView>) => boolean |
 * PanePrompt | UsageLimit | SetupScreen | null;
 * classify: (pane: string) => PaneView;
 * idle: (pane: string) => boolean;
 * unchanged: (pane: string, input: string) => boolean;
 * hints: PaneHints;
 * driver: TmuxDriver;
 * leading: () => boolean;
 * blocked: (view: ReturnType<(pane: string) => PaneView>) => boolean;
 * usageRetry: boolean;
 * observe: (snapshot: string) => string | null;
 * }} Pane operations bound to the current hints and leadership term.
 */
const reader = (driver, hints, usageRetry) => {
  const { runtime, tmux } = driver;
  // The store check yields, as does the final capture. Fence the actual
  // keypress synchronously so neither an edit nor a new term slips through.
  const epoch = runtime.ctx.leaderEpoch();
  /**
   * Is this still the term in which the submission began?
   *
   * @returns {boolean}
   * Whether the runtime can still send input under the original leader epoch.
   */
  const leading = () =>
    runtime.active &&
    runtime.ctx.isLeader() &&
    runtime.ctx.leaderEpoch() === epoch;
  /**
   * @param {string} [before] - Previous display when waiting for the first echo
   * @returns {Promise<string>}
   * A capture with another read allowed when the pane has not redrawn.
   */
  const capture = async before => {
    let pane = await driver.captureInput(hints);
    // A redraw can stop at an old prompt in scrollback or repaint the old
    // empty box. Neither shows what happened to the text we just sent.
    if (before && runtime.guard.outstanding?.provisional) {
      for (let retry = 0; retry < 2; retry++) {
        if (!before.startsWith(pane.trimEnd()) && !emptyPrompt(pane, hints)) {
          break;
        }
        await driver.sleep(driver.typeDelayMs);
        pane = await driver.captureInput(hints);
      }
      if (before.startsWith(pane.trimEnd())) {
        return pane;
      }
    }
    observeInput(runtime.guard, pane, hints);
    return pane;
  };
  /**
   * @param {string} pane - Captured terminal
   * @returns {PaneView} The pane state using this session's provider hints.
   */
  const classify = pane => classifyPane(pane, hints, runtime.clock.now());
  /**
   * @param {ReturnType<typeof classify>} view - Controls after Enter
   * @returns {boolean | PanePrompt | UsageLimit | SetupScreen | null}
   * The first refusal signal, with usage limits ignored during a usage retry.
   */
  const refused = view =>
    view.dialog || view.screen || view.prompt || (!usageRetry && view.limited);
  /**
   * @param {ReturnType<typeof classify>} view - Current controls
   * @returns {boolean} Whether typing must wait for the pane to clear.
   */
  const blocked = view =>
    blocksTyping(view) || (!usageRetry && view.limited !== null);
  /**
   * @param {string} pane - Captured terminal
   * @returns {boolean} Whether a verified blank prompt is ready for new input.
   */
  const idle = pane => {
    const view = classify(pane);
    return view.ready && !blocked(view) && emptyPrompt(pane, hints);
  };
  /**
   * @param {string} pane - Snapshot
   * @param {string} input - Expected composer
   * @returns {boolean}
   * Whether the live prompt still contains the owned text and can be submitted.
   */
  const unchanged = (pane, input) =>
    !blocked(classify(pane)) && promptInput(pane, hints) === input;
  /**
   * @param {string} snapshot - Observed terminal before a retry
   * @returns {string | null} Visible input, or null when it cannot be observed.
   */
  const observe = snapshot => observeInput(runtime.guard, snapshot, hints);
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
    observe,
  };
};

/** @typedef {ReturnType<typeof reader>} Reader */

/**
 * A CLI can take a while to render a paste.
 * @param {Reader} pane - Terminal
 * @param {string} before - Display before typing
 * @param {boolean} paste - Whether the text went through the paste buffer
 * @returns {Promise<string>}
 * The latest capture after giving the echo a chance to appear.
 */
const captureEcho = async ({ driver, capture, hints }, before, paste) => {
  let echo = await capture(before);
  let left = paste ? PASTE_WAITS : 0;
  while (left-- > 0 && !promptInput(echo, hints)) {
    await driver.sleep(driver.typeDelayMs);
    echo = await capture(before);
  }
  return echo;
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @param {TerminalWake} wake - Message to track
 * @returns {Promise<{before:string,input:string,chip:string}|'deferred'|null>}
 * Verified rendering, deferral before typing, or an unconfirmed echo
 */
const typeText = async (pane, text, wake) => {
  const { runtime, tmux, driver, capture, idle, leading, hints } = pane;
  const paste = needsPaste(text);

  let before;
  try {
    const verified = await runtime.maySend('typing into the orchestrator');
    if (!verified) {
      return 'deferred';
    }
    const valid = await wake.valid?.();
    if (valid === false) {
      return 'deferred';
    }
    before = await capture();
    if (!idle(before) || !leading()) {
      return 'deferred';
    }
  } catch (error) {
    if (wake.manual) {
      return 'deferred';
    }
    throw error;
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
  runtime.guard.outstanding = {
    kind: wake.kind,
    messageKey: wake.messageKey,
    input: text,
    provisional: true,
  };
  await driver.sleep(driver.typeDelayMs);
  const pasted = await captureEcho(pane, before, paste);
  const input = promptInput(pasted, hints) ?? '';
  const chip = paste ? pastedEcho(input, text, hints) : '';
  if (
    pane.blocked(pane.classify(pasted)) ||
    (!chip && !typedLine(pasted, text, hints))
  ) {
    return null;
  }

  const { kind, messageKey } = wake;
  runtime.guard.outstanding = { kind, messageKey, input };
  return { before, input, chip };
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
  /**
   * @param {string} pane - Captured terminal
   * @returns {boolean}
   * Whether the pane is ready for new text or still owns the recovered draft.
   */
  const safe = pane =>
    recover
      ? runtime.guard.outstanding?.input === recover && unchanged(pane, recover)
      : idle(pane);

  const first = await capture();
  if (!safe(first)) {
    return false;
  }
  await driver.sleep(REDRAW_MS);
  const before = await capture();
  if (!safe(before)) {
    return false;
  }
  if (recover) {
    const verified = await runtime.maySend('clearing a stuck nudge');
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
 * @param {TerminalWake} wake - Revalidate before every attempt
 * @returns {Promise<boolean>} Whether Enter was attempted
 */
const submitEnter = async (
  { runtime, capture, unchanged, tmux, leading },
  input,
  wake
) => {
  const verified = await runtime.maySend('submitting orchestrator input');
  if (!verified) {
    return false;
  }
  const valid = await wake.valid?.();
  if (valid === false) {
    const owned = runtime.guard.outstanding;
    if (
      wake.kind === 'direct' &&
      owned?.kind === 'direct' &&
      owned.input === input
    ) {
      retireInput(runtime.guard);
    }
    return false;
  }
  const current = await capture().catch(() => null);
  if (
    current === null ||
    runtime.guard.outstanding?.input !== input ||
    !unchanged(current, input) ||
    !leading()
  ) {
    return false;
  }
  wake.onSubmit?.();
  try {
    await tmux.sendKeys('Enter');
  } catch {
    // tmux can lose its response after applying the key. Read the pane
    // before deciding whether the same input is still safe to submit.
  }
  return true;
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @param {TerminalWake} wake - Message to track
 * @param {boolean} retry - Whether Enter was already attempted
 * @returns {Promise<{before:string,input:string,chip:string}|'deferred'|'uncertain'>}
 * The verified echo or the delivery state when no echo could be verified.
 */
const tryTyping = async (pane, text, wake, retry) => {
  const typed = await typeText(pane, text, wake).catch(error => {
    if (error instanceof PasteNotSentError) {
      // After any Enter attempt, the earlier submission may have succeeded.
      if (wake.kind === 'direct' && wake.manual && !retry) {
        throw unavailable(`${error.message}. No nudge text was sent.`, error);
      }
      return /** @type {const} */ ('deferred');
    }
    if (wake.manual) {
      return null;
    }
    throw error;
  });
  if (typed === 'deferred' && !retry) {
    return 'deferred';
  }
  if (typed === 'deferred' || !typed) {
    await trackMissingEcho(pane, wake);
    return 'uncertain';
  }
  return typed;
};

/**
 * Check the complete box twice before changing it, and again before each
 * Enter. A redraw can hide the input without the CLI taking a turn.
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @param {TerminalWake} [wake] - Work to recover and acknowledge
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (
  driver,
  hints,
  text,
  wake = { kind: 'direct' }
) => {
  if (driver.pendingTurn) {
    return 'deferred';
  }
  const pane = reader(driver, hints, wake.kind === 'usage');
  const { runtime, unchanged } = pane;
  const prepared = await prepare(pane, wake.recover);
  if (!prepared) {
    return 'deferred';
  }
  /**
   * @param {Reader} terminal - Terminal
   * @param {string} input - Verified input
   * @returns {Promise<boolean>} Whether Enter was sent for the prepared input.
   */
  const pressEnter = (terminal, input) => submitEnter(terminal, input, wake);
  let typed = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!typed) {
      typed = await tryTyping(pane, text, wake, attempt > 0);
      if (typeof typed === 'string') {
        return typed;
      }
    }
    const pressed = await pressEnter(pane, typed.input);
    if (!pressed) {
      if (wake.kind === 'direct' || wake.manual) {
        followTurn(pane, { ...typed, text }, wake, pressEnter);
      }
      return 'uncertain';
    }
    const { sent, after } = await confirmation(
      pane,
      { ...typed, text },
      wake,
      pressEnter
    );
    if (sent) {
      return 'sent';
    }
    if (after === null) {
      return 'uncertain';
    }
    if (after === typed.before) {
      typed = null;
    } else if (!unchanged(after, typed.input) || !runtime.guard.outstanding) {
      return 'uncertain';
    }
  }
  await trackStuckInput(pane, wake, !typed);
  return 'uncertain';
};
