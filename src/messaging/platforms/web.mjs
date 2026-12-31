import { invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { PlatformBase, sendDirectly } from './base.mjs';

/** @import { EventBus } from '#core/events.mjs' */
/** @import { WebChatKind, WebChatPart, WebChatService } from '#services/types.d.ts' */
/**
 * @import {
 *   DirectMessage,
 *   GroupInfo,
 *   MemberInfo,
 *   Platform,
 *   PlatformMessage,
 *   PlatformOptions,
 *   ReactionRequest,
 *   SentMessage,
 * } from '../types.d.ts'
 */

const CHAT_PREFIX = 'web:';

/**
 * Tells a person's open panels that their thread changed. Only the bus
 * carries it: it is never written to the events log, and the stream sends it
 * to that person's sessions alone.
 */
const WEB_CHAT_EVENT = 'webchat.message';

/**
 * The private chat of one person on the dashboard.
 *
 * @param {string} personId - The person
 * @returns {string} The chat id
 */
export const webChatId = personId => `${CHAT_PREFIX}${personId}`;

/**
 * The person a dashboard chat belongs to.
 *
 * @param {string | null | undefined} chatId - The chat id
 * @returns {string | null} Their id, or null for another chat
 */
const personOfChat = chatId =>
  chatId?.startsWith(CHAT_PREFIX) ? chatId.slice(CHAT_PREFIX.length) : null;

/**
 * How the panel shows a message of a kind the notifier sends.
 *
 * @param {string | undefined} kind - The notifier's kind
 * @returns {WebChatKind} The panel's kind
 */
const webKind = kind => {
  switch (kind) {
    case 'progress':
    case 'approval':
      return kind;
    case undefined:
      return 'text';
    default:
      return 'notice';
  }
};

/**
 * The parts a sent message carries besides its text.
 *
 * @param {DirectMessage} message - The message
 * @returns {WebChatPart[]} The approval it announces and the request it
 * answers
 */
const partsOf = ({ kind, ref, requestId }) => [
  ...(kind === 'approval' && ref
    ? [/** @type {WebChatPart} */ ({ type: 'approval', ref })]
    : []),
  ...(requestId
    ? [/** @type {WebChatPart} */ ({ type: 'request', requestId })]
    : []),
];

/**
 * The dashboard's own chat. Nothing to connect: messages are rows of the web
 * chat tables, and whoever has the panel open hears of new ones through the
 * event stream (`WEB_CHAT_EVENT`). Its people are People themselves (`identityOn`), so a removed
 * person is gone from it too.
 *
 * @implements {Platform}
 */
export class WebPlatform extends PlatformBase {
  platform = /** @type {const} */ ('web');
  capabilities = { reactions: true, pairing: false, members: false };
  /** @type {WebChatService} */
  #chat;
  /** @type {EventBus} */
  #events;
  /** @type {{ now(): number }} */
  #clock;
  /** @type {(() => void) | undefined} */
  #unfollow;

  /**
   * Creates a stopped web chat.
   *
   * @param {PlatformOptions} options - The channel, and the transcript
   */
  constructor({ webChat, events, clock = { now: Date.now } }) {
    super(() => clock.now());

    if (!webChat || !events) {
      throw new TypeError('the web chat needs its transcript and event bus');
    }

    this.#chat = webChat;
    this.#events = events;
    this.#clock = clock;
  }

  /**
   * Connects at once, and refreshes the panels of someone who writes on their
   * request from the Requests page: the transcript holds it by then.
   *
   * @returns {Promise<void>}
   */
  async start() {
    this.#unfollow?.();
    this.#unfollow = this.#events.on('request.replied', ({ data }) => {
      if (data.own && typeof data.personId === 'string') {
        this.announce(data.personId);
      }
    });
    this.setStatus('connected');
  }

  /**
   * Stops telling the panels of new messages.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.#unfollow?.();
    this.setStatus('stopped');
  }

  /**
   * There is no group.
   *
   * @returns {Promise<SentMessage>} Never
   */
  async sendGroup() {
    throw invalid('the dashboard chat has no group');
  }

  /**
   * Adds a message to the person's thread and tells their open panels.
   *
   * @param {DirectMessage} message - The message; `to` is the person's id
   * @returns {Promise<SentMessage>} Its id
   */
  async sendDm(message) {
    const dispatch = message.dispatch ?? sendDirectly;
    const stored = await dispatch(() =>
      this.#chat.append({
        personId: message.to,
        sourceMessageId: message.sourceMessageId,
        direction: 'out',
        kind: webKind(message.kind),
        text:
          message.kind === 'approval' ? '' : scrubText(message.text, Infinity),
        notificationKeys: message.notificationKeys,
        requiredRoles: message.requiredRoles,
        requiredPermission: message.requiredPermission,
        ownerOnly: message.ownerOnly,
        projectId: message.projectId,
        requiredProjects: message.requiredProjects ?? [],
        approvalId: message.approvalId,
        parts: partsOf(message),
        requestId: message.requestId ?? null,
      })
    );
    const messageId = String(stored.id);

    this.remember(messageId);
    this.announce(message.to, stored.id);

    return { messageId };
  }

  /**
   * Marks a person's message as taken, which the panel shows instead of an
   * emoji.
   *
   * @param {ReactionRequest} reaction - Which message
   * @returns {Promise<boolean>} True when it was theirs
   */
  async react({ chatId, messageId }) {
    const personId = personOfChat(chatId);
    const id = Number(messageId);

    if (!personId || !Number.isSafeInteger(id)) {
      return false;
    }

    const marked = await this.#chat.markReceived(personId, id);

    if (marked) {
      this.announce(personId, id);
    }

    return true;
  }

  /**
   * Ties a person's message to the request it became. The panel shows it as
   * received only once the orchestrator got that request.
   *
   * @param {{ chatId: string, messageId: string }} message - The message
   * @param {string} requestId - The request
   * @returns {Promise<void>}
   */
  async forwarded({ chatId, messageId }, requestId) {
    const personId = personOfChat(chatId);
    const id = Number(messageId);

    if (personId && Number.isSafeInteger(id)) {
      await this.#chat.linkRequest(personId, id, requestId);
      this.announce(personId, id);
    }
  }

  /**
   * There are no groups.
   *
   * @returns {Promise<GroupInfo[]>} None
   */
  async listGroups() {
    return [];
  }

  /**
   * There are no members.
   *
   * @returns {Promise<MemberInfo[]>} None
   */
  async listMembers() {
    return [];
  }

  /**
   * Hands a message the server built from a dashboard session to the router,
   * as any platform does with what arrives.
   *
   * @param {PlatformMessage} message - The message
   * @returns {void}
   */
  deliver(message) {
    const personId = personOfChat(message.chatId);

    this.emit('message', message);

    if (personId) {
      this.announce(personId, Number(message.messageId));
    }
  }

  /**
   * Refresh a person's panels without storing a rendered copy of their inbox.
   *
   * @param {string} personId - The person
   * @param {number} [messageId] - The changed message, absent for inbox
   * delivery and read marks
   * @param {string} [conversationId] - The conversation changed as a whole
   * @returns {void}
   */
  announce(personId, messageId, conversationId) {
    this.#events.emit(WEB_CHAT_EVENT, {
      id: /** @type {any} */ (undefined),
      at: this.#clock.now(),
      type: WEB_CHAT_EVENT,
      nodeId: '',
      subjectKind: null,
      subjectId: null,
      data: {
        personId,
        ...(messageId !== undefined && { messageId }),
        ...(conversationId && { conversationId }),
      },
    });
  }
}

/**
 * Creates the dashboard chat.
 *
 * @param {PlatformOptions} options - The channel and the transcript
 * @returns {WebPlatform} The platform, stopped
 */
export const createPlatform = options => new WebPlatform(options);
