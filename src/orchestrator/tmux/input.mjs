import { MAX_TYPED_LINE, PASTE_WAITS, REDRAW_MS } from '../constants.mjs';
import { unconfirmedLogin } from '../login-screen.mjs';
import { clearOwn, copies, observeInput } from '../own-text.mjs';
import { paneSignature } from '../pane-capture.mjs';
import {
  blocksTyping,
  classifyPane,
  emptyPrompt,
  pasteChip,
  promptInput,
  typedLine,
} from '../pane-input.mjs';
import { retireInput } from '../wake.mjs';
import { holdAndCapture, submitOnce } from './queued.mjs';
import { confirmation, followTurn } from './receipt.mjs';

/** @import { PanePrompt, Tmux } from './types.d.ts' */
/** @import { OrchestratorRuntime } from '../runtime.mjs' */
/**
 * @import {
 *   GuardState,
 *   PaneObservation,
 *   PaneView,
 *   PendingWork,
 *   Wake,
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
 * Update the watcher even when tmux cannot supply the latest rows.
 * @param {TmuxDriver} driver - Active session
 * @param {string} snapshot - Terminal rows, if readable
 */
const observeReceipt = async (driver, snapshot) => {
  await driver.watched?.observe(snapshot);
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
  // A queued message is never cleared or typed again, only watched.
  const stuck = ['direct', 'queued'].includes(outstanding?.kind ?? '')
    ? undefined
    : outstanding?.input;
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
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider patterns
 * @returns {Reader} Pane operations for this leadership term
 */
export const paneReader = (driver, hints) => reader(driver, hints, false);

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
  while (left-- > 0 && emptyPrompt(echo, hints)) {
    await driver.sleep(driver.typeDelayMs);
    echo = await capture(before);
  }
  return echo;
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Expected input
 * @param {Wake} wake - Message to track
 * @returns {Promise<{before:string,input:string,chip:string}|null>} Verified rendering and pre-typing snapshot
 */
const typeText = async (pane, text, wake) => {
  const { runtime, tmux, driver, leading, hints } = pane;
  const paste = text.includes('\n') || text.length > MAX_TYPED_LINE;

  const verified = await runtime.maySend('typing into the orchestrator');
  if (!verified) {
    return null;
  }
  const valid = await wake.valid?.();
  if (valid === false) {
    return null;
  }
  const before = await holdAndCapture(pane, wake);
  if (before === null) {
    return null;
  }
  // Noted before the first write, so that whatever stays in the box can later
  // be told from a person's draft.
  const { kind, messageKey, resend, approvalRefs } = wake;
  const at = runtime.clock.now();
  const earlier = copies(before, text);
  const noted = { kind, messageKey, resend, approvalRefs, text, earlier, at };
  runtime.guard.typed = noted;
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
    kind,
    messageKey,
    input: text,
    provisional: true,
  };
  await driver.sleep(driver.typeDelayMs);
  const pasted = await captureEcho(pane, before, paste);
  const input = promptInput(pasted, hints) ?? '';
  // A CLI can also collapse a long typed line.
  const chip = pasteChip(input, text) ? input : '';
  if (
    pane.blocked(pane.classify(pasted)) ||
    (!chip && !typedLine(pasted, text, hints))
  ) {
    // A queued message is never typed again, so it is watched until it shows.
    return wake.messageKey ? { before, input: text, chip: '' } : null;
  }

  runtime.guard.outstanding = { kind, messageKey, input };
  if (chip) {
    runtime.guard.typed = { ...noted, chip };
  }
  return { before, input, chip };
};

/**
 * @param {Reader} terminal - Terminal
 * @param {string} [recover] - Exact input being recovered
 * @returns {Promise<boolean>} Whether the box is ready for typing
 */
const prepare = async (terminal, recover) => {
  const { runtime, capture, unchanged, idle, driver, leading } = terminal;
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
    const { earlier } = runtime.guard.typed ?? {};
    const emptied = await clearOwn(terminal, { text: recover, earlier });
    if (!emptied) {
      return false;
    }
    const cleared = await capture();
    return idle(cleared);
  }

  return true;
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} input - Exact verified contents, including paste chips
 * @param {Wake} wake - Revalidate before every attempt
 * @returns {Promise<boolean>} Whether Enter was attempted
 */
export const submitEnter = async (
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
  const current = await capture();
  if (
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
 * @param {boolean} empty - Echo missing or input discarded
 */
const trackSubmission = ({ runtime }, empty) => {
  runtime.guard.submission ??= {
    since: runtime.clock.now(),
    attempted: false,
    alerted: false,
    empty,
  };
};

/**
 * @param {Reader} pane - Terminal
 * @param {Wake} wake - Message to track
 */
const trackMissingEcho = (pane, wake) => {
  if (wake.kind === 'direct') {
    delete pane.runtime.guard.outstanding;
  } else if (pane.runtime.guard.outstanding?.provisional) {
    trackSubmission(pane, true);
  }
};

/**
 * @param {TmuxDriver} driver - Active session
 * @returns {boolean} Whether an earlier submission is still being followed
 */
const awaiting = driver => Boolean(driver.pendingTurn || driver.watched);

/**
 * A person's message is never typed again, even over a cleared box.
 * @param {Wake} wake - What was typed
 * @param {string} after - Capture after Enter
 * @param {{before:string}} typed - Capture before typing
 * @returns {boolean} Whether an automatic wake can be typed once more
 */
const mayRetype = (wake, after, { before }) =>
  wake.kind !== 'direct' && after === before;

/**
 * @param {Reader} pane - Terminal
 * @param {string} text - Queued message
 * @param {Wake} wake - Delivery receipt
 * @param {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck ownership and submit
 * @returns {Promise<'sent'|'uncertain'>} Delivery result
 */
const typeOnce = async (pane, text, wake, pressEnter) => {
  const written = await typeText(pane, text, wake);
  return written
    ? submitOnce(pane, { ...written, text }, wake, pressEnter)
    : 'uncertain';
};

/**
 * Check the complete box twice before changing it, and again before each
 * Enter. A redraw can hide the input without the CLI taking a turn.
 * @param {TmuxDriver} driver - Interactive session
 * @param {PaneHints} hints - Provider's pane patterns
 * @param {string} text - Message or automatic wake
 * @param {Wake} [wake] - Work to recover and acknowledge
 * @returns {Promise<'sent'|'deferred'|'uncertain'>} Delivery result
 */
export const submitLine = async (
  driver,
  hints,
  text,
  wake = { kind: 'direct' }
) => {
  if (awaiting(driver)) {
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
  if (wake.kind === 'queued') {
    return typeOnce(pane, text, wake, pressEnter);
  }
  let typed = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!typed) {
      typed = await typeText(pane, text, wake);
      if (!typed) {
        trackMissingEcho(pane, wake);
        return 'uncertain';
      }
    }
    const pressed = await pressEnter(pane, typed.input);
    if (!pressed) {
      if (wake.kind === 'direct') {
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
    if (mayRetype(wake, after, typed)) {
      typed = null;
    } else if (!unchanged(after, typed.input) || !runtime.guard.outstanding) {
      return 'uncertain';
    }
  }
  trackSubmission(pane, !typed);
  return 'uncertain';
};
