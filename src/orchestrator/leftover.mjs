/**
 * Text Vespiary typed can stay in the prompt with nothing left that follows it:
 * a lost Enter, a box redrawn at another width, a half-cleared nudge. Such text
 * is sent again (a message) or deleted, so that the guard wakes from current
 * work (an automatic wake). A person's draft is never touched.
 */

import { getMessage, releaseMessage } from './message-queue.mjs';
import { clearOwn, leftoverOf } from './own-text.mjs';
import { paneSignature } from './pane-capture.mjs';
import { paneReader, submitEnter } from './tmux/input.mjs';
import { currentMessage, queueMessage } from './wake-events.mjs';

/** @import { TmuxDriver } from './tmux/driver.mjs' */
/** @import { Reader } from './tmux/input.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Seen, TypedText } from './leftover-types.d.ts' */
/** @import { Tmux } from './types.d.ts' */

/** After the guard's own recovery, which comes after one minute. */
export const LEFTOVER_MS = 2 * 60_000;
/** A terminal that typed this lately has someone at it. */
const CLIENT_IDLE_MS = 5 * 60_000;
/** An echo can show this late. */
const ECHO_MS = 60_000;
/** Enter presses for a message before it is deleted and queued again. */
const SENDS = 2;
/** Attempts, counted until a turn is confirmed, before the text is let be. */
export const MAX_TRIES = 3;

/**
 * @param {Tmux} tmux - Live session
 * @returns {Promise<number | null | undefined>} How long ago an attached
 * terminal last typed, null with none attached, undefined when tmux cannot say
 */
export const clientIdle = async tmux => {
  if (!tmux.clientIdleMs) {
    return null;
  }
  try {
    return await tmux.clientIdleMs();
  } catch {
    return undefined;
  }
};

/**
 * @param {number | null | undefined} idle - From `clientIdle`
 * @returns {boolean} Whether a person was seen typing lately
 */
export const isTyping = idle =>
  typeof idle === 'number' && idle < CLIENT_IDLE_MS;

/**
 * @param {TmuxDriver} driver - Active session
 * @param {Seen} seen - The pane
 * @returns {'whole' | 'part' | null} Our own text, sitting at an idle prompt
 */
const candidate = (driver, { view, input }) => {
  const { typed } = driver.runtime.guard;
  const occupied =
    view.busy ||
    view.dialog ||
    view.prompt ||
    view.screen ||
    view.limited ||
    driver.pendingTurn ||
    (driver.watched && !driver.watched.overdue());
  return typed && input && !occupied ? leftoverOf(input, typed) : null;
};

/**
 * A box left empty at an idle prompt has nothing of ours. Forgetting it keeps a
 * later recall of the same text, with the arrow keys, a person's own.
 * @param {TmuxDriver} driver - Active session
 * @param {string | null} input - What the box holds
 */
const settle = ({ runtime, pendingTurn }, input) => {
  const { typed } = runtime.guard;
  if (input === '' && !pendingTurn && typed) {
    if (runtime.clock.now() - typed.at >= ECHO_MS) {
      delete runtime.guard.typed;
    }
  }
};

/**
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {string} input - What the box holds
 * @returns {{signature: string, since: number, tries: number}} How long it has
 */
const track = ({ guard, clock }, input) => {
  const signature = paneSignature(input);
  const before = guard.leftover;
  if (
    before?.signature !== signature ||
    before.since < (guard.typed?.at ?? 0)
  ) {
    const tries = before?.tries ?? 0;
    guard.leftover = { signature, since: clock.now(), tries };
    return guard.leftover;
  }
  return before;
};

/**
 * Only a person's words that exist nowhere else are sent as they are: a queued
 * message, or an administrator's. Everything else is rebuilt from current work.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {TypedText} typed - What the box holds
 * @returns {Promise<boolean>} Whether to submit it
 */
const wanted = async (runtime, { messageKey, resend }) => {
  if (!messageKey) {
    return Boolean(resend);
  }
  const held = await getMessage(runtime, messageKey, true);
  if (!held) {
    return false;
  }
  return currentMessage(runtime, { ...held, key: messageKey });
};

/**
 * It was still in the box, so it was never submitted: a person's message may
 * be typed again, and its decisions offered again.
 * @param {TmuxDriver} driver - Active session
 * @param {TypedText} typed - What the box held
 */
export const requeue = async (driver, typed) => {
  const { messageKey, resend, approvalRefs = [] } = typed;
  const { runtime, unconfirmed } = driver;
  for (const ref of approvalRefs) {
    unconfirmed.delete(ref);
  }
  if (resend) {
    await queueMessage(runtime, resend);
  }
  if (!messageKey) {
    return;
  }
  await releaseMessage(runtime, messageKey);
  unconfirmed.delete(messageKey);
  if (driver.watched?.key === messageKey) {
    driver.watched = null;
  }
};

/**
 * @param {TmuxDriver} driver - Active session
 * @param {Reader} pane - Terminal
 */
const discard = async (driver, pane) => {
  const { guard } = driver.runtime;
  const typed = /** @type {TypedText} */ (guard.typed);
  const cleared = await clearOwn(pane, typed);
  if (!cleared) {
    return;
  }
  await requeue(driver, typed);
  delete guard.outstanding;
  delete guard.typed;
  guard.submission = null;
};

/**
 * @param {TmuxDriver} driver - Active session
 * @param {Seen & {input: string}} seen - The box holds our text
 * @param {'whole' | 'part'} own - How much of it
 * @param {number} tries - This attempt's number
 */
const act = async (driver, { hints, input }, own, tries) => {
  const { runtime } = driver;
  const typed = /** @type {TypedText} */ (runtime.guard.typed);
  const pane = paneReader(driver, hints);
  const message = await wanted(runtime, typed);
  const send = message && own === 'whole' && tries <= SENDS;
  runtime.log.warn(
    { kind: typed.kind, own, tries },
    send ? 'sending unsent input again' : 'deleting unsent input'
  );
  if (!send) {
    await discard(driver, pane);
    return;
  }
  const { kind, messageKey } = typed;
  runtime.guard.outstanding = { kind, messageKey, input };
  await submitEnter(pane, input, { kind, messageKey });
};

/**
 * Sends or deletes our own text once it has sat at an idle prompt, with nobody
 * typing in an attached terminal.
 * @param {TmuxDriver} driver - Active session
 * @param {Seen} seen - The pane
 */
export const recoverLeftover = async (driver, seen) => {
  const { runtime } = driver;
  const own = candidate(driver, seen);
  if (!own) {
    settle(driver, seen.input);
    return;
  }
  const input = /** @type {string} */ (seen.input);
  const stuck = track(runtime, input);
  const due = runtime.clock.now() - stuck.since >= LEFTOVER_MS;
  if (!due || stuck.tries >= MAX_TRIES) {
    return;
  }
  const idle = await clientIdle(driver.tmux);
  // Without an answer from tmux nothing shows that nobody is typing.
  if (idle === undefined || isTyping(idle)) {
    return;
  }
  const leading = await runtime.maySend('recovering unsent input');
  if (!leading) {
    return;
  }
  const tries = stuck.tries + 1;
  runtime.guard.leftover = { ...stuck, since: runtime.clock.now(), tries };
  await act(driver, { ...seen, input }, own, tries);
};
