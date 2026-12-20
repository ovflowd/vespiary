import { turnEvidence } from './composer.mjs';
import { markTyped } from './guard.mjs';
import { paneSignature } from './pane.mjs';

/** @import { Reader } from './tmux-input.mjs' */
/** @import { Wake } from './types.d.ts' */

const RECEIPT_WAIT_MS = 120_000;

/**
 * The composer may look idle during a redraw before the provider reports
 * a terminal failure. Confirm the same completed reply on the next capture.
 * @param {Reader} pane - Terminal
 * @param {Wake} wake - Delivery receipt
 */
const replyCheck = (pane, wake) => {
  /** @type {string | null} */
  let previous = null;
  /**
   * @param {string} snapshot - Display after Enter
   * @param {ReturnType<typeof turnEvidence>} evidence - Submitted turn
   * @param {boolean} busy - Whether the provider is working
   */
  return (snapshot, evidence, busy) => {
    if (pane.hints.failed?.length) {
      const current =
        evidence === 'answered' && pane.idle(snapshot)
          ? paneSignature(snapshot)
          : null;
      const ready = current !== null && current === previous;
      previous = current;
      return ready;
    }
    return (
      evidence === 'answered' ||
      pane.usageRetry ||
      !pane.hints.limited.length ||
      (wake.kind === 'direct' && busy)
    );
  };
};

/**
 * History can precede a usage refusal by any number of redraws. Keep
 * watching the same turn under the original leadership term until it
 * receives a reply, is refused or is displaced by a different turn.
 * @param {Reader} pane - Terminal
 * @param {{before:string,text:string,chip:string}} input - Expected submission
 * @param {Wake} wake - Delivery receipt
 */
const receiptCheck = (pane, { before, text, chip }, wake) => {
  const { classify, runtime, hints, leading, refused } = pane;
  const session = runtime.session;
  const replied = replyCheck(pane, wake);
  /** @param {string} snapshot - Display after Enter */
  return async snapshot => {
    const view = classify(snapshot);
    if (!leading() || runtime.session !== session || refused(view)) {
      return 'stop';
    }
    const evidence =
      turnEvidence(before, snapshot, text, hints) ||
      (chip && turnEvidence(before, snapshot, chip, hints));
    if (evidence === 'failed') {
      return 'failed';
    }
    const ready = replied(snapshot, evidence || null, view.busy);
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
 * @param {Reader} pane - Terminal
 * @param {Wake} wake - Work that needs manual verification
 */
const uncertainDelivery = async ({ runtime, driver, leading }, wake) => {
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
  delete runtime.guard.outstanding;
  runtime.guard.submission = null;
  await runtime.raise({
    type: 'alert',
    kind: 'orchestrator.nudge_pending',
    level: 'warn',
    text: 'Orchestrator delivery is uncertain. Check the pane (vespiary orchestrator attach) before retrying.',
  });
};

/** @typedef {{before:string,text:string,input:string,chip:string}} TypedInput */

/**
 * Continue watching an accepted echo or an unclear redraw. Bound the wait
 * for proof at an idle prompt, in the composer or during a redraw.
 * @param {Reader} pane - Terminal
 * @param {TypedInput} input - Expected submission
 * @param {Wake} wake - Delivery receipt
 * @param {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck ownership and submit
 */
export const followTurn = (pane, input, wake, pressEnter) => {
  const { driver, runtime } = pane;
  const check = receiptCheck(pane, input, wake);
  let waitingSince = runtime.clock.now();
  let retried = false;
  /**
   * Retry Enter once after the guard observes the same owned input.
   * @param {string} snapshot - Previous capture
   */
  const retryEnter = async snapshot => {
    const owned = pane.observe(snapshot);
    if (
      (wake.kind !== 'direct' && wake.kind !== 'queued') ||
      retried ||
      owned !== input.input ||
      runtime.guard.outstanding?.input !== owned ||
      !pane.unchanged(snapshot, owned)
    ) {
      return snapshot;
    }
    retried = true;
    const pressed = await pressEnter(pane, owned);
    if (!pressed) {
      return snapshot;
    }
    await driver.sleep(driver.typeDelayMs);
    return pane.capture().catch(() => null);
  };
  /** @param {string} initial - Guard observation */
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
      if (result === 'sent') {
        await wake.onReply?.();
      }
      return false;
    }
    const now = runtime.clock.now();
    if (result !== 'failed' && pane.classify(snapshot).busy) {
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
    return !pane.observe(snapshot) || Boolean(runtime.guard.outstanding);
  };
};

/**
 * @param {Reader} pane - Terminal
 * @param {TypedInput} input - Expected submission
 * @param {Wake} wake - Delivery receipt
 * @param {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck ownership and submit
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
    if (result === 'stop' || result === 'sent') {
      return { sent: result === 'sent', after: null };
    }
    if (result === 'failed') {
      await uncertainDelivery(pane, wake);
      return { sent: false, after: null };
    }
    if (result === 'pending') {
      recorded = true;
      delete runtime.guard.outstanding;
    }
  }
  const unchanged = after !== null && pane.unchanged(after, input.input);
  const watch =
    wake.kind === 'direct' || (wake.kind === 'queued' && !unchanged);
  if (recorded || watch) {
    followTurn(pane, input, wake, pressEnter);
    return { sent: false, after: null };
  }
  return { sent: false, after };
};
