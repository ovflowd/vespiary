import { transcriptOf } from '../composer.mjs';
import { markTyped } from '../guard.mjs';
import { paneSignature } from '../pane-capture.mjs';
import { needsPaste } from '../pane-input.mjs';
import { endAlerts } from '../start-backoff.mjs';
import { turnWatch } from '../turn-watch.mjs';
import { queuedMessages } from '../wake-events.mjs';

/** @import { Reader } from './input.mjs' */
/** @import { TurnEvidence } from '../turn-watch.mjs' */
/** @import { TerminalWake } from './types.d.ts' */

const RECEIPT_WAIT_MS = 120_000;

/**
 * The composer may look idle during a redraw before the provider reports
 * a terminal failure. Confirm the same completed reply on the next capture.
 * What someone types meanwhile is not part of it.
 * @param {Reader} pane - Terminal
 * @param {TerminalWake} wake - Delivery receipt
 * @returns {(snapshot: string, evidence: TurnEvidence, view:
 * ReturnType<Reader['classify']>) => boolean}
 * A predicate that decides whether the latest evidence can confirm delivery.
 */
const replyCheck = (pane, wake) => {
  /** @type {string | null} */
  let previous = null;
  /**
   * @param {string} snapshot - Display after Enter
   * @param {TurnEvidence} evidence - Submitted turn
   * @param {ReturnType<Reader['classify']>} view - Its controls
   * @returns {boolean}
   * Whether this capture is sufficient to accept the reply as a receipt.
   */
  return (snapshot, evidence, view) => {
    if (pane.hints.failed?.length) {
      const current =
        evidence === 'answered' && view.ready && !pane.blocked(view)
          ? transcriptOf(snapshot, pane.hints).lines.join('\n').trimEnd()
          : null;
      const ready = current !== null && current === previous;
      previous = current;
      return ready;
    }
    return (
      evidence === 'answered' ||
      pane.usageRetry ||
      !pane.hints.limited.length ||
      (wake.kind === 'direct' && view.busy)
    );
  };
};

/**
 * A dialog in the middle of a turn holds it until a human answers.
 * @param {ReturnType<Reader['classify']>} view - Current controls
 * @returns {boolean}
 * Whether the pane needs a human answer rather than provider recovery.
 */
const asksHuman = view =>
  (view.dialog || view.prompt !== null) &&
  view.screen === null &&
  view.limited === null;

/**
 * @param {ReturnType<Reader['classify']>} view - Current controls
 * @param {string} result - What the receipt check returned
 * @returns {boolean} Whether the turn should remain pending.
 */
const turnHeld = (view, result) =>
  view.busy || (result === 'pending' && asksHuman(view));

/**
 * History can precede a usage refusal by any number of redraws. Keep
 * watching the same turn under the original leadership term until it
 * receives a reply, is refused or is displaced by a different turn.
 * @param {Reader} pane - Terminal
 * @param {{before:string,text:string,chip:string}} input - Expected submission
 * @param {TerminalWake} wake - Delivery receipt
 * @returns {(snapshot: string) => Promise<"failed" | "missing" | "pending" |
 * "sent" | "stop">}
 * A receipt reader scoped to one submission and leadership term.
 */
const receiptCheck = (pane, input, wake) => {
  const { classify, runtime, leading, refused } = pane;
  const session = runtime.session;
  const replied = replyCheck(pane, wake);
  const turn = turnWatch(pane, input);
  /**
   * @param {string} snapshot - Display after Enter
   * @returns {Promise<"failed" | "missing" | "pending" | "sent" | "stop">}
   * The current delivery verdict for the captured pane.
   */
  return async snapshot => {
    const view = classify(snapshot);
    if (!leading() || runtime.session !== session) {
      return 'stop';
    }
    if (refused(view)) {
      return turn.accepted && asksHuman(view) ? 'pending' : 'stop';
    }
    const evidence = turn.read(snapshot, view);
    // The CLI shows an error it is still retrying under its spinner.
    if (evidence === 'queued' || (evidence === 'failed' && view.busy)) {
      return 'pending';
    }
    if (evidence === 'failed') {
      return 'failed';
    }
    const ready = replied(snapshot, evidence, view);
    if (!evidence) {
      return 'missing';
    }
    if (!ready) {
      return 'pending';
    }
    const confirmed = await runtime.stillLeader(
      'recording orchestrator delivery'
    );
    if (!confirmed || !leading()) {
      return 'stop';
    }
    runtime.guard = markTyped(runtime.guard, paneSignature(snapshot));
    delete runtime.guard.outstanding;
    await runtime.services.requests.recordWake(wake.requests ?? []);
    return 'sent';
  };
};

/**
 * A restart must not replay text that may already have reached the CLI.
 * @param {Reader} pane - Terminal
 * @param {string} key - Queued nudge
 */
const retireNudge = async ({ runtime, driver, leading }, key) => {
  const confirmed = await runtime.stillLeader('retiring an unconfirmed nudge');
  if (confirmed && leading()) {
    await runtime.kvDelete(key);
    driver.unconfirmed.delete(key);
  }
};

/**
 * @param {Reader} pane - Terminal
 * @param {TerminalWake} wake - Work that needs manual verification
 */
export const uncertainDelivery = async (pane, wake) => {
  const { runtime, driver, leading } = pane;
  // A retry can retire the request before Enter. Keep the verified echo
  // for the guard to clear without submitting it.
  if (!leading() || runtime.guard.outstanding?.obsolete) {
    return;
  }
  if (wake.messageKey) {
    driver.unconfirmed.add(wake.messageKey);
  }
  for (const ref of wake.approvalRefs ?? []) {
    driver.unconfirmed.add(ref);
  }
  const held = Boolean(wake.messageKey || wake.approvalRefs?.length);
  driver.uncertain ||= held && !wake.manual;
  delete runtime.guard.outstanding;
  runtime.guard.submission = null;
  await runtime.raise({
    type: 'alert',
    // Nothing sends a held item again, so other work does not settle it.
    kind: held
      ? 'orchestrator.delivery_uncertain'
      : 'orchestrator.nudge_pending',
    level: 'warn',
    text: 'Orchestrator delivery is uncertain. Check the pane (vespiary orchestrator attach) before retrying.',
    details: wake.manual,
  });
  if (wake.manual && wake.messageKey) {
    await retireNudge(pane, wake.messageKey);
  }
};

/**
 * @param {Reader} pane - Terminal
 * @param {boolean} empty - Echo missing or input discarded
 * @param {TerminalWake} [wake] - Guard delivery
 */
const trackSubmission = ({ runtime }, empty, wake) => {
  runtime.guard.submission ??= {
    since: runtime.clock.now(),
    attempted: false,
    alerted: false,
    empty,
    messageKey: wake?.messageKey,
  };
};

/**
 * @param {Reader} pane - Terminal
 * @param {TerminalWake} wake - Message to track
 */
export const trackMissingEcho = async (pane, wake) => {
  if (wake.manual) {
    await uncertainDelivery(pane, wake);
    return;
  }
  if (wake.kind === 'direct') {
    delete pane.runtime.guard.outstanding;
  } else if (pane.runtime.guard.outstanding?.provisional) {
    trackSubmission(pane, true, wake);
  }
};

/**
 * @param {Reader} pane - Terminal
 * @param {TerminalWake} wake - Message to track
 * @param {boolean} empty - Whether the input disappeared
 */
export const trackStuckInput = async (pane, wake, empty) => {
  if (wake.manual) {
    await uncertainDelivery(pane, wake);
    return;
  }
  trackSubmission(pane, empty, wake);
};

/**
 * Ends the alert about uncertain deliveries once what they carried no longer
 * waits.
 * @param {Reader['driver']} driver - Active session
 * @param {{ref:string}[]} approvals - Decisions that still wait
 */
export const settleUncertain = async (driver, approvals) => {
  const { runtime, unconfirmed } = driver;
  if (!driver.uncertain) {
    return;
  }
  const messages = await queuedMessages(runtime);
  const waiting = [...messages.map(m => m.key), ...approvals.map(a => a.ref)];
  if (!waiting.some(key => unconfirmed.has(key))) {
    await endAlerts(
      runtime,
      'orchestrator.delivery_uncertain',
      'No longer waiting'
    );
    driver.uncertain = false;
  }
};

/** @typedef {{before:string,text:string,input:string,chip:string}} TypedInput */
/** @typedef {ReturnType<typeof receiptCheck>} ReceiptCheck */

/**
 * @param {Reader} pane - Terminal
 * @param {TerminalWake} wake - Delivery receipt
 * @param {string} result - Latest receipt verdict
 */
const reportRefusal = async (pane, wake, result) => {
  if (result === 'failed' || (result === 'stop' && wake.manual)) {
    await uncertainDelivery(pane, wake);
  }
};

/**
 * @param {Reader} pane - Terminal
 * @param {TypedInput} input - Expected submission
 * @param {TerminalWake} wake - Delivery receipt
 * @param {string | null} after - Latest capture
 * @returns {boolean} Whether to wait beyond the initial confirmation captures
 */
const needsWatcher = (pane, input, wake, after) => {
  const manualPaste = wake.manual && needsPaste(input.text);
  if (wake.kind === 'direct' && !manualPaste) {
    return true;
  }
  return Boolean(
    (wake.kind === 'queued' || manualPaste) &&
    (after === null || !pane.unchanged(after, input.input))
  );
};

/**
 * @param {Reader} pane - Terminal
 * @param {string} snapshot - Latest capture
 * @param {string} expected - Composer text before Enter
 * @returns {boolean} Whether the same owned draft can take another Enter
 */
const ownsDraft = (pane, snapshot, expected) =>
  pane.observe(snapshot) === expected &&
  pane.runtime.guard.outstanding?.input === expected &&
  pane.unchanged(snapshot, expected);

/**
 * @param {Reader} pane - Terminal
 * @param {string} input - Owned draft
 * @param {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck and submit
 * @returns {Promise<string | null | undefined>} New capture, null on error, or undefined if blocked
 */
const refreshAfterEnter = async (pane, input, pressEnter) => {
  const pressed = await pressEnter(pane, input);
  if (pressed) {
    await pane.driver.sleep(pane.driver.typeDelayMs);
    return pane.capture().catch(() => null);
  }
};

/**
 * @param {Reader} pane - Terminal
 * @param {TerminalWake} wake - Delivery receipt
 * @param {string} result - Final receipt verdict
 */
const completeWatcher = async (pane, wake, result) => {
  if (result === 'sent') {
    await wake.onReply?.();
  } else {
    await reportRefusal(pane, wake, result);
  }
};

/**
 * Continue watching an accepted echo or an unclear redraw. Bound the wait
 * for proof at an idle prompt, in the composer or during a redraw.
 * @param {Reader} pane - Terminal
 * @param {TypedInput & { check?: ReceiptCheck }} input - Expected submission
 * @param {TerminalWake} wake - Delivery receipt
 * @param {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck ownership and submit
 */
export const followTurn = (pane, input, wake, pressEnter) => {
  const { driver, runtime } = pane;
  // What was seen right after Enter still counts once it has scrolled away.
  const check = input.check ?? receiptCheck(pane, input, wake);
  let waitingSince = runtime.clock.now();
  let retried = false;
  /**
   * Retry Enter once after the guard observes the same owned input.
   * @param {string} snapshot - Previous capture
   * @returns {Promise<string | null>}
   * The refreshed capture, the original one if no retry ran, or null on error.
   */
  const retryEnter = async snapshot => {
    if (
      (wake.kind !== 'direct' && wake.kind !== 'queued') ||
      retried ||
      !ownsDraft(pane, snapshot, input.input)
    ) {
      return snapshot;
    }
    retried = true;
    const refreshed = await refreshAfterEnter(pane, input.input, pressEnter);
    return refreshed === undefined ? snapshot : refreshed;
  };
  /**
   * @param {string} initial - Guard observation
   * @returns {Promise<boolean>}
   * Whether the guard should continue waiting for confirmation.
   */
  driver.pendingTurn = async initial => {
    let snapshot = initial;
    let result = await check(snapshot);
    if (result === 'missing') {
      const retryCapture = await retryEnter(initial);
      if (retryCapture === null) {
        return true;
      }
      snapshot = retryCapture;
      if (snapshot !== initial) {
        result = await check(snapshot);
      }
    }
    if (result === 'sent' || result === 'stop') {
      await completeWatcher(pane, wake, result);
      return false;
    }
    const now = runtime.clock.now();
    if (turnHeld(pane.classify(snapshot), result)) {
      waitingSince = now;
      return true;
    }
    if (
      result === 'failed' ||
      now - waitingSince >= RECEIPT_WAIT_MS ||
      (retried && pane.unchanged(snapshot, input.input))
    ) {
      await uncertainDelivery(pane, wake);
      return false;
    }
    const typed = pane.observe(snapshot);
    return (
      result === 'pending' ||
      Boolean(wake.manual || !typed || runtime.guard.outstanding)
    );
  };
};

/**
 * @param {Reader} pane - Terminal
 * @param {TypedInput} input - Expected submission
 * @param {TerminalWake} wake - Delivery receipt
 * @param {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck ownership and submit
 * @returns {Promise<{ sent: boolean; after: string | null; }>}
 * Confirmation status and any capture to use for a guarded retry.
 */
export const confirmation = async (pane, input, wake, pressEnter) => {
  const { capture, driver, runtime } = pane;
  const check = receiptCheck(pane, input, wake);
  let after = null;
  let recorded = false;
  for (const delayed of [false, true]) {
    if (delayed) {
      await driver.sleep(driver.typeDelayMs);
    }
    after = await capture().catch(() => null);
    if (after === null) {
      continue;
    }
    const result = await check(after);
    if (result === 'stop' || result === 'sent' || result === 'failed') {
      await reportRefusal(pane, wake, result);
      return { sent: result === 'sent', after: null };
    }
    if (result === 'pending') {
      recorded = true;
      delete runtime.guard.outstanding;
    }
  }
  if (recorded || needsWatcher(pane, input, wake, after)) {
    followTurn(pane, { ...input, check }, wake, pressEnter);
    return { sent: false, after: null };
  }
  return { sent: false, after };
};
