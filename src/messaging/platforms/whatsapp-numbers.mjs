import { unavailable } from '#core/errors.mjs';
import { every } from '#core/schedule.mjs';

import { askLids } from './whatsapp-lib.mjs';

/** @import { WASocket } from '@whiskeysockets/baileys' */
/** @import { Logger } from 'pino' */
/** @import { Timing } from './whatsapp-session.mjs' */

/**
 * @typedef {object} NumbersDeps
 * @property {() => WASocket | null} socket - The socket, while it is connected
 * @property {() => Promise<string[]>} phones - The phone numbers in People,
 * digits only, always in the same order
 * @property {Timing} timing - How often to look and ask, and how long to wait
 * for an answer and keep it
 * @property {Logger} log - Logger
 */

/** @typedef {{ phone: string, at: number }} NamedPhone Phone digits, and when WhatsApp last named the LID for them */

/**
 * Which LIDs WhatsApp's servers have for the phone numbers in People. They are
 * asked ahead, for all numbers at once: when the channel connects, when the
 * numbers change, and once a day, as a number can move to another account. So
 * nothing but its address is needed to know who sent a message.
 */
export class WhatsAppNumbers {
  #deps;
  /** The numbers in People when last looked, as one text */
  #wanted = '';
  /** The last question */
  #asked = { phones: '', at: 0 };
  /** @type {{ phones: string, at: number, byLid: Map<string, NamedPhone>, missing: boolean }} The last answer, and whether a number got no LID */
  #answer = { phones: '', at: 0, byLid: new Map(), missing: false };
  /** Questions in a row without an answer */
  #failures = 0;
  /** @type {NodeJS.Timeout | undefined} */
  #timer;

  /**
   * Knows no number yet.
   *
   * @param {NumbersDeps} deps - Socket, People, timing and logger
   */
  constructor(deps) {
    this.#deps = deps;
  }

  /**
   * Starts to look for changed numbers and old answers.
   *
   * @returns {void}
   */
  start() {
    const { timing, log } = this.#deps;

    clearInterval(this.#timer);
    this.#timer = every(
      timing.numberCheckMs,
      () => this.check(),
      error => log.warn({ err: error }, 'numbers in People could not be read')
    );
  }

  /**
   * Stops looking.
   *
   * @returns {void}
   */
  stop() {
    clearInterval(this.#timer);
  }

  /**
   * The phone number in People that belongs to a LID.
   *
   * @param {string} lid - The LID
   * @returns {string} Phone digits, or an empty string
   */
  phoneOf(lid) {
    const named = this.#answer.byLid.get(lid);

    return named && this.#isKept(named.at) ? named.phone : '';
  }

  /**
   * Retrieve the cached phone alias for inbound conflict detection.
   * @param {string} phone - Phone digits from the private chat
   * @returns {string} The cached account, or an empty string
   */
  lidFor(phone) {
    for (const [lid, named] of this.#answer.byLid) {
      if (named.phone === phone && this.#isKept(named.at)) {
        return lid;
      }
    }
    return '';
  }

  /**
   * Replace the prior alias in both lookup directions after a private link.
   * @param {string} phone - Verified phone digits
   * @param {string} lid - Current account
   */
  rememberAccount(phone, lid) {
    const { byLid } = this.#answer;
    for (const [previous, named] of byLid) {
      if (named.phone === phone) {
        byLid.delete(previous);
      }
    }
    byLid.set(lid, { phone, at: Date.now() });
  }

  /**
   * Retrieve fresh address evidence for a private link or group membership.
   * @param {string[]} phones - Phone addresses from a link or the roster
   * @returns {Promise<Map<string, string>>} A complete mapping of asked phone digits by current LID
   */
  async currentAccounts(phones) {
    const { socket, timing } = this.#deps;
    const connection = socket();
    if (!connection) {
      throw unavailable('WhatsApp disconnected before checking accounts');
    }
    const accounts = await askLids(
      connection,
      phones,
      timing.numberAskMs
    ).catch(error => {
      throw unavailable('Could not verify current WhatsApp accounts', error);
    });
    if (connection !== socket()) {
      throw unavailable('WhatsApp reconnected while checking accounts');
    }
    if (accounts.size !== new Set(phones).size) {
      throw unavailable(
        'WhatsApp returned incomplete or ambiguous account evidence'
      );
    }
    return accounts;
  }

  /**
   * Whether WhatsApp answered for every number in People, so that a LID without
   * a number is nobody's there.
   *
   * @returns {boolean} True once it did
   */
  isComplete() {
    const { phones, at } = this.#answer;

    return this.#isKept(at) && phones === this.#wanted;
  }

  /**
   * Asks WhatsApp, if there is a reason to. A failed question is only logged,
   * and asked again after a while.
   *
   * @param {{ connected?: boolean }} [options] - Whether the channel has just
   * connected, which is always a reason
   * @returns {Promise<void>}
   */
  async check({ connected = false } = {}) {
    const { socket, phones, timing, log } = this.#deps;
    const list = await phones();

    this.#wanted = list.join(' ');

    const connection = socket();

    if (!connection || !(connected || this.#isDue())) {
      return;
    }

    const question = { phones: this.#wanted, at: Date.now() };

    this.#asked = question;

    try {
      const byLid = await askLids(connection, list, timing.numberAskMs);

      // A later question may have been answered already.
      if (this.#asked === question) {
        const missing = byLid.size < list.length;
        const known = this.#leftOut(list, byLid);

        for (const [lid, phone] of byLid) {
          known.set(lid, { phone, at: question.at });
        }

        this.#failures = 0;
        this.#answer = { ...question, byLid: known, missing };
      }
    } catch (error) {
      this.#failures += 1;
      log.warn(
        { err: error },
        'whatsapp did not say which accounts the numbers in People belong to'
      );
    }
  }

  /**
   * What is known about numbers that an answer leaves out, as WhatsApp may
   * answer without some of them. It keeps the time when WhatsApp last said it,
   * so it ends as any answer does. A number or LID that the answer does name
   * counts as it says.
   *
   * @param {string[]} phones - The numbers asked for
   * @param {Map<string, string>} byLid - The answer
   * @returns {Map<string, NamedPhone>} The earlier phone digits by LID
   */
  #leftOut(phones, byLid) {
    const named = new Set(byLid.values());

    return new Map(
      [...this.#answer.byLid].filter(
        ([lid, { phone }]) =>
          phones.includes(phone) && !named.has(phone) && !byLid.has(lid)
      )
    );
  }

  /**
   * Whether an answer is recent enough to go by.
   *
   * @param {number} at - When it was asked for
   * @returns {boolean} False before the first one
   */
  #isKept(at) {
    return Date.now() - at < this.#deps.timing.numberKeepMs;
  }

  /**
   * Whether it is time to ask: the numbers changed since the last question, or
   * it got no answer, or an old one. An answer without a LID for some number
   * gets old sooner.
   *
   * @returns {boolean} True when it is
   */
  #isDue() {
    const { numberMissingMs, numberRefreshMs, numberRetryMs } =
      this.#deps.timing;
    const { phones, at, missing } = this.#answer;
    const now = Date.now();

    if (this.#asked.phones !== this.#wanted) {
      return true;
    }

    const answered =
      phones === this.#wanted &&
      now - at < (missing ? numberMissingMs : numberRefreshMs);

    const wait = Math.min(
      numberRetryMs * 2 ** Math.max(0, this.#failures - 1),
      numberMissingMs
    );

    return !answered && now - this.#asked.at >= wait;
  }
}
