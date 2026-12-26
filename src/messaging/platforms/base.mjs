import { EventEmitter } from 'node:events';

import { trimOldest } from '#core/collections.mjs';

import { sameStatus } from '../channel-status.mjs';
import { PLATFORM_IDS_REMEMBERED } from '../constants.mjs';

/** @import { DispatchDm } from '../direct-message.d.ts' */
/** @import { ChannelStatus, StatusInfo, StatusReason } from '../types.d.ts' */

/** @type {DispatchDm} Submit a direct message that has no dispatch guard. */
export const sendDirectly = send => send();

/**
 * Status tracking, event fan-out and a memory of recently sent message ids,
 * shared by every adapter.
 */
export class PlatformBase {
  #now;
  #emitter = new EventEmitter();
  /** @type {StatusInfo} */
  #info;
  /** @type {Set<string>} Insertion-ordered, so the oldest id is dropped first */
  #sent = new Set();

  /**
   * Starts out stopped.
   *
   * @param {() => number} [now] - Time source for status changes
   */
  constructor(now = Date.now) {
    this.#now = now;
    this.#info = {
      status: 'stopped',
      detail: null,
      since: now(),
      account: null,
    };
  }

  /**
   * Listens for messages, reactions or status changes.
   *
   * @param {'message' | 'reaction' | 'status'} event - Which event
   * @param {(payload: any) => void} listener - Called with each payload
   * @returns {void}
   */
  on(event, listener) {
    this.#emitter.on(event, listener);
  }

  /**
   * The current connection status.
   *
   * @returns {StatusInfo} A copy of it
   */
  status() {
    return { ...this.#info };
  }

  /**
   * Hands an inbound message or reaction to the listeners.
   *
   * @param {'message' | 'reaction'} event - Which event
   * @param {unknown} payload - The normalized payload
   * @returns {void}
   */
  emit(event, payload) {
    this.#emitter.emit(event, payload);
  }

  /**
   * Records and announces a status change (repeats of the same status, detail
   * and reason are not announced).
   *
   * @param {ChannelStatus} status - The new status
   * @param {string | null} [detail] - Why, for people
   * @param {StatusReason | null} [reason] - Why, for programs
   * @returns {void}
   */
  setStatus(status, detail = null, reason = null) {
    const next = { ...this.#info, status, detail, reason };

    if (sameStatus(this.#info, next)) {
      return;
    }

    this.#info = { ...next, since: this.#now() };
    this.#emitter.emit('status', { ...this.#info });
  }

  /**
   * Records which account the adapter is connected as.
   *
   * @param {string | null} account - The bot's or phone's account
   * @returns {void}
   */
  setAccount(account) {
    this.#info = { ...this.#info, account };
  }

  /**
   * Records whether a device is linked, on a platform that pairs one. Like
   * the account, it is announced with the status change that follows.
   *
   * @param {boolean} linked - True once a device is linked
   * @returns {void}
   */
  setLinked(linked) {
    this.#info = { ...this.#info, linked };
  }

  /**
   * Remembers a message the bot sent, so its echo is not taken for an inbound
   * message.
   *
   * @param {string} messageId - The id it was sent with
   * @returns {void}
   */
  remember(messageId) {
    this.#sent.delete(messageId);
    this.#sent.add(messageId);
    trimOldest(this.#sent, PLATFORM_IDS_REMEMBERED);
  }

  /**
   * Whether the bot sent this message recently.
   *
   * @param {string} messageId - The message id
   * @returns {boolean} True for one of the last sent messages
   */
  isSent(messageId) {
    return this.#sent.has(messageId);
  }
}
