import { trimOldest } from '#core/collections.mjs';
import { forbidden, invalid } from '#core/errors.mjs';

import { WHATSAPP_INBOUND_REMEMBERED } from '../constants.mjs';
import { runAfter, runDetached } from '../task-runners.mjs';
import { PlatformBase, sendDirectly } from './base.mjs';
import { normalizeInbound } from './whatsapp-inbound.mjs';
import {
  digits,
  isLidJid,
  isPhoneJid,
  jidOf,
  lidOf,
  userOf,
} from './whatsapp-jid.mjs';
import {
  selfOf,
  watchGroupChanges,
  WhatsAppDirectory,
} from './whatsapp-members.mjs';
import { WhatsAppNumbers } from './whatsapp-numbers.mjs';
import { WhatsAppSession } from './whatsapp-session.mjs';

/** @import { WAMessage, WASocket } from '@whiskeysockets/baileys' */
/** @import { Logger } from 'pino' */
/**
 * @import {
 *   ChannelConfig,
 *   DirectMessage,
 *   GroupInfo,
 *   GroupMessage,
 *   MemberInfo,
 *   PairingInfo,
 *   Platform,
 *   PlatformOptions,
 *   ReactionRequest,
 *   SentMessage,
 *   StatusInfo,
 * } from '../types.d.ts'
 */
/** @import { InboundContext } from './whatsapp-inbound.mjs' */

/** How many digits a phone number has, country code included (E.164). */
const PHONE_NUMBER = /^\d{7,15}$/;

/**
 * The phone numbers among ids in People, always in the same order.
 *
 * @param {string[]} ids - The ids: numbers in any format, or LIDs
 * @returns {string[]} Phone digits
 */
const phonesIn = ids => {
  const phones = ids
    .filter(id => !isLidJid(id))
    .map(digits)
    .filter(phone => PHONE_NUMBER.test(phone));

  return [...new Set(phones)].toSorted();
};

/**
 * WhatsApp as a linked device through Baileys (unofficial: the number can be
 * banned; use one you can lose). The session lives in the encrypted kv store;
 * pairing is by QR (preferred) or phone-number code.
 *
 * @implements {Platform}
 */
class WhatsAppPlatform extends PlatformBase {
  platform = /** @type {const} */ ('whatsapp');
  capabilities = { reactions: true, pairing: true, members: true };
  /** @type {ChannelConfig} */
  #channel;
  /** @type {Logger} */
  #log;
  #session;
  #numbers;
  #directory;
  /** @type {Map<string, { key: any, message: any }>} Recent inbound messages, to quote and react to them */
  #inbound = new Map();
  /** @type {Promise<void>} Inbound messages are handled one at a time, in order */
  #received = Promise.resolve();
  /** @type {InboundContext} */
  #inboundContext;

  /**
   * Creates a stopped adapter.
   *
   * @param {PlatformOptions} options - Channel, kv, logger, the ids in People
   * and an optional Baileys override
   */
  constructor({ channel, kv, log, lib, identities = async () => [] }) {
    super();
    this.#channel = channel;
    this.#log = log;
    this.#session = new WhatsAppSession({
      platform: this,
      kv,
      log,
      lib,
      /**
       * Queues a notified message.
       *
       * @param {WAMessage} msg - The message
       * @returns {void}
       */
      onMessage: msg => this.#queueInbound(msg),
      /**
       * Forgets the phone, account and members of a wiped session.
       *
       * @returns {void}
       */
      onReset: () => {
        this.setLinked(false);
        this.setAccount(null);
        this.#directory.reset();
      },
    });
    this.#numbers = new WhatsAppNumbers({
      /**
       * The connected socket.
       *
       * @returns {WASocket | null} The socket, or null while there is none
       */
      socket: () =>
        this.status().status === 'connected' ? this.#session.socket : null,
      /**
       * The phone numbers in People.
       *
       * @returns {Promise<string[]>} Phone digits, sorted
       */
      phones: async () => {
        const ids = await identities();

        return phonesIn(ids);
      },
      timing: this.#session.timing,
      log,
    });
    this.#directory = new WhatsAppDirectory({
      /**
       * The current socket.
       *
       * @returns {WASocket | null} The socket
       */
      socket: () => this.#session.socket,
      group: channel.group,
      cacheMs: this.#session.timing.memberCacheMs,
      numbers: this.#numbers,
    });
    this.#inboundContext = this.#createInboundContext();
    this.on('status', info => this.#onStatus(info));
  }

  /**
   * Connects, opening a pairing window when the session is not linked yet.
   *
   * @returns {Promise<void>}
   */
  async start() {
    this.#numbers.start();
    await this.#session.start();
  }

  /**
   * Closes the WhatsApp socket; the paired session stays on disk.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.#numbers.stop();
    await this.#session.stop();
    this.setStatus('stopped');
  }

  /**
   * Opens a pairing window: a QR, or a code for a phone number (from the call
   * or the channel options).
   *
   * @param {{ phone?: string | null }} [options] - Phone number for a code
   * @returns {Promise<PairingInfo>} The pairing state
   */
  async pairing(options = {}) {
    const phone = String(options.phone ?? this.#channel.options?.phone ?? '');

    return this.#session.pair(digits(phone));
  }

  /**
   * The current QR or code, without side effects.
   *
   * @returns {PairingInfo} The pairing state
   */
  pairingState() {
    return this.#session.pairingInfo();
  }

  /**
   * Unlinks the device and forgets the session.
   *
   * @returns {Promise<void>}
   */
  async logout() {
    await this.#session.logout();
    this.setStatus('needs_pairing', 'logged out; pair again', 'logged_out');
  }

  /**
   * Posts in the group, mentioning people by phone number or LID; a reply
   * quotes the message it answers.
   *
   * @param {GroupMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendGroup({ text, mentions = [], replyTo = null }) {
    const socket = this.#session.openSocket();
    const { group } = this.#channel;

    if (!group) {
      throw invalid(`channel ${this.#channel.id} has no group`);
    }

    const jids = mentions
      .map(mention => jidOf(mention.platformId))
      .filter(jid => userOf(jid));
    const content = jids.length
      ? {
          text: `${text}\n${jids.map(jid => `@${userOf(jid)}`).join(' ')}`,
          mentions: jids,
        }
      : { text };
    const quoted = replyTo ? this.#inbound.get(replyTo) : undefined;
    const sent = await socket.sendMessage(
      group,
      content,
      quoted ? { quoted } : undefined
    );

    return this.#sent(sent);
  }

  /**
   * Check the same group membership for readiness and private submission.
   * @param {string} id - The account or phone to reach
   * @param {boolean} [fresh] - Whether this is a submission check
   * @returns {Promise<boolean>} Whether this bot may reach the recipient
   */
  async canDm(id, fresh) {
    this.#session.openSocket();
    return !this.#channel.group || this.#directory.isMember(id, fresh);
  }

  /**
   * Resolve the phone that sent a private link using a current server answer.
   * @param {string} chatId - The authenticated private address
   * @returns {Promise<string | undefined>} The current LID, if available
   */
  async #resolveDmAccount(chatId) {
    const phone = userOf(chatId);
    if (isPhoneJid(chatId) && PHONE_NUMBER.test(phone)) {
      const accounts = await this.#numbers.currentAccounts([phone]);
      return accounts.keys().next().value;
    }
  }

  /**
   * Refresh inbound aliases with the server answer used to redeem the code.
   * @param {string} chatId - The authenticated private phone address
   * @param {string} account - The account verified by WhatsApp for that address
   */
  rememberPrivateAccount(chatId, account) {
    if (isPhoneJid(chatId) && isLidJid(account)) {
      this.#numbers.rememberAccount(userOf(chatId), account);
    }
  }

  /**
   * Messages a member of the group privately.
   *
   * @param {DirectMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendDm({ to, text, chatId = null, dispatch = sendDirectly }) {
    const socket = this.#session.openSocket();
    const id = isLidJid(to) ? to : digits(to);

    const jid = this.#directory.addressOf(id, chatId);
    const revision = this.#directory.revision;
    const member = await this.canDm(lidOf(jid) || id, true);
    if (!member) {
      throw forbidden(
        "private messages only go to members of the channel's group"
      );
    }

    const sent = await dispatch(() => {
      if (
        socket !== this.#session.openSocket() ||
        revision !== this.#directory.revision
      ) {
        throw forbidden(
          'WhatsApp group membership changed before private delivery'
        );
      }
      return socket.sendMessage(jid, { text });
    });

    return this.#sent(sent);
  }

  /**
   * Reacts to a message.
   *
   * @param {ReactionRequest} reaction - The reaction
   * @returns {Promise<boolean>} True when it was set
   */
  async react({ chatId, messageId, emoji }) {
    const sock = this.#session.socket;

    if (!sock || this.status().status !== 'connected') {
      return false;
    }

    const key = this.#inbound.get(messageId)?.key ?? {
      remoteJid: chatId,
      id: messageId,
      fromMe: false,
    };

    try {
      await sock.sendMessage(chatId, { react: { text: emoji, key } });

      return true;
    } catch (error) {
      this.#log.debug({ err: error }, 'whatsapp reaction failed');

      return false;
    }
  }

  /**
   * The groups the account is in.
   *
   * @returns {Promise<GroupInfo[]>} The groups, by name
   */
  async listGroups() {
    const socket = this.#session.openSocket();
    const groups = await socket.groupFetchAllParticipating();

    return Object.values(groups)
      .map(group => ({
        id: String(group.id),
        name: String(group.subject ?? group.id),
        size: Array.isArray(group.participants)
          ? group.participants.length
          : null,
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The group's members whose phone number is known, freshly listed.
   *
   * @returns {Promise<MemberInfo[]>} The members
   */
  async listMembers() {
    this.#session.openSocket();
    const list = await this.#directory.members(true);

    return list
      .filter(participant => participant.phone)
      .map(participant => ({
        platformId: participant.phone,
        displayName: null,
        admin: participant.admin,
      }));
  }

  /**
   * What inbound normalization needs.
   *
   * @returns {InboundContext} The context
   */
  #createInboundContext() {
    return {
      group: this.#channel.group,
      /**
       * The bot's own ids.
       *
       * @returns {{ user: string, lid: string }} Its phone number and LID
       */
      self: () => selfOf(this.#session.socket),
      /**
       * Says who an address belongs to.
       *
       * @param {string | null | undefined} jid - The address
       * @returns {Promise<string>} Phone digits, a LID, or empty
       */
      identify: async jid => this.#directory.identify(jid),
      /**
       * Retrieve the cached phone alias for inbound conflict detection.
       * @param {string} phone - Phone digits from the message address
       * @returns {string} Cached account from WhatsApp's directory answer
       */
      lidFor: phone => this.#numbers.lidFor(phone),
      /**
       * Look up the current account for a phone-addressed private link.
       * @param {string} chatId - The authenticated private address
       * @returns {Promise<string | undefined>} The current LID, if available
       */
      resolveDmAccount: chatId => this.#resolveDmAccount(chatId),
      /**
       * Whether a LID that belongs to nobody in People was checked.
       *
       * @returns {boolean} True once WhatsApp answered
       */
      isChecked: () => this.#numbers.isComplete(),
      /**
       * Whether the bot sent a message.
       *
       * @param {string} id - Message id
       * @returns {boolean} True for a recent bot message
       */
      isSent: id => this.isSent(id),
      /**
       * Streams a message's media.
       *
       * @param {WAMessage} msg - The message
       * @returns {Promise<AsyncIterable<Uint8Array>>} The stream
       */
      download: msg => this.#session.downloadMedia(msg),
      log: this.#log,
    };
  }

  /**
   * Asks WhatsApp about the numbers in People over a new connection.
   *
   * @param {StatusInfo} info - The new status
   * @returns {void}
   */
  #onStatus({ status }) {
    this.#directory.reset();
    const socket = this.#session.socket;
    if (status !== 'connected' || !socket) {
      return;
    }

    if (this.#channel.group) {
      watchGroupChanges(socket, id => {
        if (socket === this.#session.socket && id === this.#channel.group) {
          this.#directory.reset();
        }
      });
    }
    runDetached(
      () => this.#numbers.check({ connected: true }),
      error =>
        this.#log.warn({ err: error }, 'numbers in People could not be read')
    );
  }

  /**
   * Remembers a sent message's id.
   *
   * @param {WAMessage | undefined} sent - What Baileys returned
   * @returns {{ messageId: string }} The id, empty when WhatsApp gave none
   */
  #sent(sent) {
    const messageId = String(sent?.key?.id ?? '');

    if (messageId) {
      this.remember(messageId);
    }

    return { messageId };
  }

  /**
   * Queues an inbound message behind the ones before it.
   *
   * @param {WAMessage} msg - The message
   * @returns {void}
   */
  #queueInbound(msg) {
    this.#received = runAfter(
      this.#received,
      () => this.#onInbound(msg),
      error => this.#log.warn({ err: error }, 'whatsapp inbound failed')
    );
  }

  /**
   * Emits a person's message or reaction.
   *
   * @param {WAMessage} msg - The message
   * @returns {Promise<void>}
   */
  async #onInbound(msg) {
    const inbound = await normalizeInbound(msg, this.#inboundContext);

    if (!inbound) {
      return;
    }

    if (inbound.event === 'message' && msg.key?.id) {
      this.#inbound.set(String(msg.key.id), {
        key: msg.key,
        message: msg.message,
      });
      trimOldest(this.#inbound, WHATSAPP_INBOUND_REMEMBERED);
    }

    this.emit(inbound.event, inbound.payload);
  }
}

/**
 * Creates a WhatsApp adapter.
 *
 * @param {PlatformOptions} options - Channel, kv, logger and an optional
 * Baileys override
 * @returns {WhatsAppPlatform} The adapter, stopped
 */
export const createPlatform = options => new WhatsAppPlatform(options);
