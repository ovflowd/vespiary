/**
 * A queued message is typed once. After that only Enter is ever pressed again,
 * while the input box still holds it, until the transcript shows it was
 * submitted, by Vespiary or by a person. Without that proof it stays held.
 */

import {
  getMessage,
  releaseMessage,
  reserveMessage,
} from '../message-queue.mjs';
import { pasteChip, promptInput, typedLine } from '../pane-input.mjs';
import { receiptCheck } from './receipt.mjs';

/** Claude Code shows shorter text as it was typed. */
const SHORTEST_FOLDED = 200;

/** @import { Reader } from './input.mjs' */
/** @import { Wake } from '../types.d.ts' */
/**
 * @typedef {object} Watched
 * @property {string} key - Held queue entry
 * @property {() => boolean} overdue - Whether a person should hear of it
 * @property {(snapshot: string) => Promise<void>} observe - Look at the pane
 */

/** When the last Enter is pressed. */
const LAST_ENTER_MS = 60_000;
/** How long an idle prompt may go without proof before a person is told. */
const OVERDUE_MS = 120_000;

/**
 * @typedef {object} Delivery
 * @property {Reader} pane - Terminal
 * @property {Wake} wake - Delivery receipt
 * @property {string} text - What was typed
 * @property {string} input - What the box holds, the text until it shows
 * @property {ReturnType<typeof receiptCheck>} check - Transcript receipt
 * @property {(pane: Reader, input: string) => Promise<boolean>} pressEnter - Recheck ownership and submit
 * @property {number} since - When it was typed
 * @property {number} presses - Enter presses so far
 * @property {boolean} busy - Whether the last look found the CLI working
 * @property {boolean} sent - Whether the transcript confirmed it
 */

/**
 * A queued message is held before the first write, so that nothing which
 * happens next can get it typed again.
 * @param {Reader} pane - Terminal
 * @param {Wake} wake - Message to type
 * @returns {Promise<string|null>} The idle display, or null to write nothing
 */
export const holdAndCapture = async (
  { runtime, capture, idle, leading },
  { messageKey }
) => {
  if (messageKey) {
    const reserved = await reserveMessage(runtime, messageKey);
    if (!reserved) {
      return null;
    }
  }
  /** Nothing was written, so the message stays queued. */
  const release = async () => {
    if (messageKey) {
      await releaseMessage(runtime, messageKey);
    }
  };
  const before = await capture().catch(async error => {
    await release();
    throw error;
  });
  if (idle(before) && leading()) {
    return before;
  }
  await release();
  return null;
};

/**
 * @param {Delivery} delivery - Typed message
 * @param {number} [limit] - How long it may wait
 * @returns {boolean} Whether it has waited that long at an idle prompt
 */
const overdue = ({ pane, busy, since }, limit = OVERDUE_MS) =>
  !busy && pane.runtime.clock.now() - since >= limit;

/**
 * @param {Delivery} delivery - Typed message
 * @returns {Promise<boolean>} Whether there is still something to watch
 */
const stillOurs = async ({ pane, wake }) => {
  const { runtime } = pane;
  if (!pane.leading()) {
    return false;
  }
  const key = /** @type {string} */ (wake.messageKey);
  const held = await getMessage(runtime, key, true);
  return Boolean(held);
};

/**
 * The first echo can be late or hidden, so the box may first show the message
 * on a later look.
 * @param {Delivery} delivery - Typed message
 * @param {string} snapshot - Latest capture
 * @param {string} box - What its input box holds
 * @returns {boolean} Whether the box holds the message, now owned by the guard
 */
const holdsMessage = (delivery, snapshot, box) => {
  const { pane, wake, text } = delivery;
  // A chip says nothing about its text, so a person's paste looks the same:
  // believe it only before the first Enter and for text long enough to fold.
  const folded =
    delivery.presses === 0 &&
    (text.includes('\n') || text.length > SHORTEST_FOLDED) &&
    pasteChip(box, text);
  const shown =
    box === delivery.input || typedLine(snapshot, text, pane.hints) || folded;
  if (!shown) {
    return false;
  }
  const { kind, messageKey } = wake;
  delivery.input = box;
  pane.runtime.guard.outstanding = { kind, messageKey, input: box };
  return true;
};

/**
 * Stop waiting for a message that left the box, or never reached it.
 * @param {Delivery} delivery - Typed message
 * @returns {false} Nothing left to watch
 */
const giveUp = ({ pane, wake }) => {
  const { guard } = pane.runtime;
  if (guard.outstanding?.messageKey === wake.messageKey) {
    delete guard.outstanding;
  }
  return false;
};

/**
 * @param {Delivery} delivery - Typed message
 * @param {string} snapshot - Latest capture, empty if unreadable
 * @returns {Promise<boolean>} Whether to keep watching
 */
const look = async (delivery, snapshot) => {
  const ours = await stillOurs(delivery);
  if (!ours || !snapshot) {
    return ours;
  }
  const { pane, wake } = delivery;
  const verdict = await delivery.check(snapshot);
  if (verdict === 'sent') {
    delivery.sent = true;
    await wake.onReply?.();
    return false;
  }
  const view = pane.classify(snapshot);
  delivery.busy = view.busy;
  const box = promptInput(snapshot, pane.hints);
  if (box === '') {
    // It left the box without proof: held, so that later messages can go.
    const lost =
      verdict === 'failed' || pane.refused(view) || overdue(delivery);
    return lost ? giveUp(delivery) : true;
  }
  return box === null ? true : pressAgain(delivery, snapshot, box);
};

/**
 * Press Enter for a message the box still holds: once more soon after it shows,
 * and once when it has waited.
 * @param {Delivery} delivery - Typed message
 * @param {string} snapshot - Latest capture
 * @param {string} box - What its input box holds
 * @returns {Promise<boolean>} Whether to keep watching
 */
const pressAgain = async (delivery, snapshot, box) => {
  const { pane } = delivery;
  const due =
    delivery.presses < 2 ||
    (delivery.presses < 3 && overdue(delivery, LAST_ENTER_MS));
  if (!due || !holdsMessage(delivery, snapshot, box)) {
    return true;
  }
  if (!pane.unchanged(snapshot, box)) {
    return true;
  }
  const pressed = await delivery.pressEnter(pane, box);
  if (!pressed) {
    return true;
  }
  delivery.presses++;
  await pane.driver.sleep(pane.driver.typeDelayMs);
  const after = await pane.capture().catch(() => '');
  return look(delivery, after);
};

/**
 * @param {Reader} pane - Terminal
 * @param {{before:string,text:string,input:string,chip:string}} typed - What the box holds
 * @param {Wake} wake - Delivery receipt
 * @param {Delivery['pressEnter']} pressEnter - Recheck ownership and submit
 * @returns {Promise<'sent'|'uncertain'>} Whether it is already confirmed
 */
export const submitOnce = async (pane, typed, wake, pressEnter) => {
  const { driver, runtime } = pane;
  const session = runtime.session;
  /** @type {Delivery} */
  const delivery = {
    pane,
    wake,
    pressEnter,
    text: typed.text,
    input: typed.input,
    check: receiptCheck(pane, typed, wake),
    since: runtime.clock.now(),
    presses: 0,
    busy: false,
    sent: false,
  };
  /** @type {Watched} */
  const watched = {
    key: /** @type {string} */ (wake.messageKey),
    /** @returns {boolean} Whether a person should hear of it */
    overdue: () => overdue(delivery),
    /** @param {string} snapshot - Latest capture, empty if unreadable */
    async observe(snapshot) {
      let keep = runtime.session === session;
      if (keep) {
        keep = await look(delivery, snapshot);
      }
      if (!keep) {
        driver.watched = null;
      }
    },
  };
  driver.watched = watched;
  const pressed = await pressEnter(pane, typed.input);
  delivery.presses = pressed ? 1 : 0;
  for (let turn = 0; turn < 2 && driver.watched; turn++) {
    await driver.sleep(driver.typeDelayMs);
    const after = await pane.capture().catch(() => '');
    await watched.observe(after);
  }
  return delivery.sent ? 'sent' : 'uncertain';
};
