import { forbidden, unavailable } from '#core/errors.mjs';

import { PlatformBase, sendDirectly } from './base.mjs';
import { tooLarge } from './download.mjs';
import { PLATFORM_SPECS } from './index.mjs';

/**
 * @import {
 *   AttachmentKind,
 *   ChannelConfig,
 *   ChannelStatus,
 *   DirectMessage,
 *   GroupInfo,
 *   GroupMessage,
 *   MemberInfo,
 *   Mention,
 *   PairingInfo,
 *   Platform,
 *   PlatformAttachment,
 *   PlatformMessage,
 *   PlatformOptions,
 *   PlatformReaction,
 *   ReactionRequest,
 *   SentMessage,
 *   StatusReason,
 *   UserNames,
 * } from '../types.d.ts'
 */

/** @typedef {{ type: 'group', text: string, mentions: Mention[], replyTo: string | null, messageId: string }} SentGroupItem */
/** @typedef {{ type: 'dm', to: string, chatId: string | null, text: string, messageId: string }} SentDmItem */
/** @typedef {{ type: 'react', chatId: string, messageId: string, emoji: string }} SentReaction */
/** @typedef {SentGroupItem | SentDmItem | SentReaction} SentItem */

/**
 * @typedef {object} InjectedFile
 * @property {AttachmentKind} [kind] - Attachment kind; `file` when omitted
 * @property {string | null} [mime] - MIME type
 * @property {string | null} [name] - File name
 * @property {Buffer} data - Its content
 * @property {number | null} [size] - Declared size; the content's length when
 * omitted
 */

/** @typedef {Partial<PlatformMessage> & { text?: string, from: string, name?: string, files?: InjectedFile[] }} InjectedMessage */
/** @typedef {Partial<PlatformReaction> & { from: string, messageId: string, emoji: string }} InjectedReaction */

/**
 * An injected file as an attachment whose download honours the size cap.
 *
 * @param {InjectedFile} file - The file
 * @returns {PlatformAttachment} The attachment
 */
const attachmentOf = file => ({
  kind: file.kind ?? 'file',
  mime: file.mime ?? null,
  size: file.size === undefined ? file.data.length : file.size,
  name: file.name ?? null,
  /**
   * Returns the content, unless it is over the cap.
   *
   * @param {number} maxBytes - Size cap
   * @returns {Promise<Buffer>} The content
   */
  download: async maxBytes => {
    if (file.data.length > maxBytes) {
      throw tooLarge(maxBytes);
    }

    return file.data;
  },
});

/**
 * What a test uses to drive a memory platform: what was sent, injected messages
 * and reactions, failures and pairing.
 */
class MemoryControls {
  /** @type {SentItem[]} */
  sent = [];
  #platform;
  #group;
  #counter = 0;
  #failures = 0;
  /** @type {Set<string>} */
  #refused;
  /** @type {string | null} */
  #qr = null;

  /**
   * Controls for one memory platform.
   *
   * @param {PlatformBase} platform - The platform driven
   * @param {ChannelConfig} channel - Its channel
   * @param {string[]} refused - Ids that refuse DMs from the start
   */
  constructor(platform, channel, refused) {
    this.#platform = platform;
    this.#group = channel.group ?? 'group-1';
    this.#refused = new Set(refused);
  }

  /** @returns {string | null} The QR shown while pairing */
  get qr() {
    return this.#qr;
  }

  /**
   * Makes DMs to `to` fail as if the user blocked the bot.
   *
   * @param {string} to - Platform id
   * @returns {Set<string>} The refusing ids
   */
  refuseDm(to) {
    return this.#refused.add(to);
  }

  /**
   * Whether DMs to `to` are refused.
   *
   * @param {string} to - Platform id
   * @returns {boolean} True when refused
   */
  refuses(to) {
    return this.#refused.has(to);
  }

  /**
   * Makes the next `count` sends fail as if the network were down.
   *
   * @param {number} [count] - How many
   * @returns {void}
   */
  failSends(count = 1) {
    this.#failures = count;
  }

  /**
   * Uses up one injected failure, if any is left.
   *
   * @returns {boolean} True when this send must fail
   */
  takeFailure() {
    if (this.#failures <= 0) {
      return false;
    }

    this.#failures -= 1;

    return true;
  }

  /**
   * The next message id.
   *
   * @param {string} [prefix] - `m` for sent messages, `in` for injected ones
   * @returns {string} A fresh id
   */
  nextId(prefix = 'm') {
    this.#counter += 1;

    return `${prefix}${this.#counter}`;
  }

  /**
   * Shows a new pairing QR.
   *
   * @returns {string} The QR payload
   */
  newQr() {
    this.#qr = `memory-qr-${this.nextId()}`;

    return this.#qr;
  }

  /**
   * Changes the status, as an adapter would on a connection change.
   *
   * @param {ChannelStatus} status - The status
   * @param {string | null} [detail] - Why
   * @param {StatusReason | null} [reason] - Why, for programs
   * @returns {void}
   */
  setStatus(status, detail = null, reason = null) {
    this.#platform.setStatus(status, detail, reason);
  }

  /**
   * Links a device or forgets it, as WhatsApp's session would; announced with
   * the next status.
   *
   * @param {boolean} linked - Whether a device is linked
   * @returns {void}
   */
  setLinked(linked) {
    this.#platform.setLinked(linked);
  }

  /**
   * Marks pairing as done.
   *
   * @returns {void}
   */
  completePairing() {
    this.#qr = null;
    this.#platform.setLinked(true);
    this.#platform.setStatus('connected');
  }

  /**
   * Injects an inbound message (in the group unless `chatKind` says otherwise).
   *
   * @param {InjectedMessage} message - The message
   * @returns {PlatformMessage} The payload emitted
   */
  receive(message) {
    const { from, name, files = [], ...rest } = message;
    /** @type {PlatformMessage} */
    const payload = {
      chatKind: 'group',
      chatId: this.#group,
      messageId: this.nextId('in'),
      sender: { platformId: from, displayName: name ?? null },
      text: '',
      forwarded: [],
      quoted: null,
      mentionsBot: false,
      at: Date.now(),
      ...rest,
      attachments: files.map(attachmentOf),
    };

    this.#platform.emit('message', payload);

    return payload;
  }

  /**
   * Injects a reaction as if a person had reacted in the group.
   *
   * @param {InjectedReaction} reaction - The reaction
   * @returns {PlatformReaction} The payload emitted
   */
  reactTo(reaction) {
    const { from, ...rest } = reaction;
    /** @type {PlatformReaction} */
    const payload = {
      chatKind: 'group',
      chatId: this.#group,
      sender: { platformId: from, displayName: null },
      at: Date.now(),
      ...rest,
    };

    this.#platform.emit('reaction', payload);

    return payload;
  }
}

/**
 * In-process platform for tests and local experiments: it records what is sent
 * and lets a test inject messages and reactions. `channel.options` may set
 * `reactions: false`, `members: [...]`, `groups: [...]`, `refuseDm: [...]`.
 *
 * @implements {Platform}
 */
export class MemoryPlatform extends PlatformBase {
  platform = /** @type {const} */ ('memory');
  capabilities;
  memory;
  #channel;
  /** @type {Record<string, any>} */
  #options;

  /**
   * Creates a stopped memory platform.
   *
   * @param {PlatformOptions} options - The channel
   */
  constructor({ channel }) {
    super();
    this.#channel = channel;
    this.#options = channel.options ?? {};
    this.capabilities = {
      reactions: this.#options.reactions !== false,
      pairing: true,
      members: true,
    };
    this.memory = new MemoryControls(
      this,
      channel,
      this.#options.refuseDm ?? []
    );
  }

  /**
   * Connects at once, unless `needsPairing` is set. Standing in for a
   * platform that pairs, it has a device linked unless it needs pairing.
   *
   * @returns {Promise<void>}
   */
  async start() {
    const { needsPairing } = this.#options;

    this.setAccount('memory-bot');

    if (PLATFORM_SPECS[this.#channel.platform].pairs) {
      this.setLinked(!needsPairing);
    }

    this.setStatus(needsPairing ? 'needs_pairing' : 'connected');
  }

  /**
   * Marks the platform stopped; nothing is connected to close.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.setStatus('stopped');
  }

  /**
   * Records a group message.
   *
   * @param {GroupMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendGroup({ text, mentions = [], replyTo = null }) {
    this.#assertUp();

    const messageId = this.memory.nextId();

    this.memory.sent.push({
      type: 'group',
      text,
      mentions,
      replyTo,
      messageId,
    });
    this.remember(messageId);

    return { messageId };
  }

  /**
   * Records a private message.
   *
   * @param {DirectMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendDm({ to, text, chatId = null, dispatch = sendDirectly }) {
    return dispatch(async () => {
      this.#assertUp();

      if (this.memory.refuses(to)) {
        throw forbidden(`${to} cannot be reached privately`);
      }

      const messageId = this.memory.nextId();

      this.memory.sent.push({ type: 'dm', to, chatId, text, messageId });
      this.remember(messageId);

      return { messageId };
    });
  }

  /**
   * Records a reaction the hub sent, unless reactions are off or it is offline.
   *
   * @param {ReactionRequest} reaction - The reaction
   * @returns {Promise<boolean>} False when reactions are off or the platform is
   * down
   */
  async react({ chatId, messageId, emoji }) {
    if (
      this.#options.reactions === false ||
      this.status().status !== 'connected'
    ) {
      return false;
    }

    this.memory.sent.push({ type: 'react', chatId, messageId, emoji });

    return true;
  }

  /**
   * The configured groups, or one.
   *
   * @returns {Promise<GroupInfo[]>} The groups
   */
  async listGroups() {
    return (
      this.#options.groups ?? [
        { id: this.#channel.group ?? 'group-1', name: 'Memory group', size: 2 },
      ]
    );
  }

  /**
   * Match the fixture's private delivery policy.
   * @param {string} id - Destination account
   * @returns {Promise<boolean>} Whether this fixture accepts the recipient
   */
  async canDm(id) {
    this.#assertUp();
    return !this.memory.refuses(id);
  }

  /**
   * The configured members.
   *
   * @returns {Promise<MemberInfo[]>} The members
   */
  async listMembers() {
    return this.#options.members ?? [];
  }

  /**
   * A configured user's names.
   *
   * @param {string} platformId - The user id
   * @returns {Promise<UserNames | null>} The names, or null for none
   */
  async describeUser(platformId) {
    return this.#options.users?.[platformId] ?? null;
  }

  /**
   * Shows a new QR, unless connected.
   *
   * @returns {Promise<PairingInfo>} The pairing state
   */
  async pairing() {
    if (this.status().status === 'connected') {
      return { status: 'connected', qr: null, code: null, expiresInSec: null };
    }

    const qr = this.memory.newQr();

    this.setStatus('needs_pairing', 'scan the QR code', 'pairing');

    return { status: 'needs_pairing', qr, code: null, expiresInSec: 60 };
  }

  /**
   * The current pairing state.
   *
   * @returns {PairingInfo} The pairing state
   */
  pairingState() {
    const { status } = this.status();
    const { qr } = this.memory;

    return {
      status,
      qr: status === 'connected' ? null : qr,
      code: null,
      expiresInSec: qr ? 60 : null,
    };
  }

  /**
   * Forgets the session, so the platform needs pairing again.
   *
   * @returns {Promise<void>}
   */
  async logout() {
    this.setLinked(false);
    this.setStatus('needs_pairing', 'logged out', 'logged_out');
  }

  /**
   * Fails a send that an injected failure or the status forbids.
   *
   * @returns {void}
   */
  #assertUp() {
    if (this.memory.takeFailure()) {
      throw unavailable('memory channel is down');
    }

    if (this.status().status !== 'connected') {
      throw unavailable('memory channel is not connected');
    }
  }
}

/**
 * Creates a memory platform.
 *
 * @param {PlatformOptions} options - The channel
 * @returns {MemoryPlatform} The platform, stopped
 */
export const createPlatform = options => new MemoryPlatform(options);
