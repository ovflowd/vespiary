import { parseCommand } from '../intent.mjs';
import { readLimited } from './download.mjs';
import {
  contextOf,
  isDmJid,
  isPhoneJid,
  lidOf,
  textOf,
  unwrap,
  userOf,
} from './whatsapp-jid.mjs';

/** @import { proto, WAMessage } from '@whiskeysockets/baileys' */
/** @import { Logger } from 'pino' */
/**
 * @import {
 *   AttachmentKind,
 *   PlatformAttachment,
 *   PlatformMessage,
 *   PlatformReaction,
 *   Sender,
 * } from '../types.d.ts'
 */

/**
 * @typedef {object} InboundContext
 * @property {string | null} group - The channel's group
 * @property {() => { user: string, lid: string }} self - The bot's phone number
 * and LID
 * @property {(jid: string | null | undefined) => Promise<string>} identify -
 * Says who an address belongs to
 * @property {(phone: string) => string} lidFor - Cached alias for detecting
 * conflicting sender identities
 * @property {(chatId: string) => Promise<string | undefined>} resolveDmAccount -
 * Current account for a phone-addressed private link
 * @property {() => boolean} isChecked - Whether WhatsApp was asked about the
 * numbers in People, so that an unknown LID is none of them
 * @property {(messageId: string) => boolean} isSent - Whether the bot sent a
 * message
 * @property {(msg: WAMessage) => Promise<AsyncIterable<Uint8Array>>} download
 * - Streams a message's media
 * @property {Logger} log - Logger
 */

/**
 * A sender as the hub gets them. `lid` is the WhatsApp account associated
 * with the sender when their phone number is known. `unchecked` says that WhatsApp was not asked yet
 * whether an unknown LID belongs to somebody in People.
 *
 * @typedef {Sender & { lid?: string, unchecked?: true }} WhatsAppSender
 */
/** @typedef {{ event: 'message', payload: PlatformMessage } | { event: 'reaction', payload: PlatformReaction }} InboundEvent */
/** @typedef {{ mimetype?: string | null, fileLength?: number | Long | null, fileName?: string | null }} MediaInfo */

/**
 * What WhatsApp sets on a message that was forwarded, or shared from a channel,
 * a business or an AI chat.
 */
const FORWARD_MARKS = /** @type {const} */ ([
  'isForwarded',
  'forwardingScore',
  'forwardOrigin',
  'forwardReachScore',
  'forwardedNewsletterMessageInfo',
  'businessMessageForwardInfo',
  'forwardedAiBotMessageInfo',
  'botMessageSharingInfo',
]);

/**
 * A message's media as an attachment.
 *
 * @param {InboundContext} context - Media download
 * @param {WAMessage} msg - The message
 * @param {MediaInfo} media - The media's metadata
 * @param {AttachmentKind} kind - Attachment kind
 * @returns {PlatformAttachment} The attachment
 */
const attachment = (context, msg, media, kind) => ({
  kind,
  mime: media.mimetype ?? null,
  size:
    media.fileLength === undefined || media.fileLength === null
      ? null
      : Number(media.fileLength),
  name: media.fileName ?? null,
  /**
   * Downloads and decrypts the media.
   *
   * @param {number} maxBytes - Size cap
   * @returns {Promise<Buffer>} The content
   */
  download: async maxBytes => {
    const stream = await context.download(msg);

    return readLimited(stream, maxBytes);
  },
});

/**
 * Every media item a message carries.
 *
 * @param {InboundContext} context - Media download
 * @param {WAMessage} msg - The message
 * @param {proto.IMessage} body - Its unwrapped content
 * @returns {PlatformAttachment[]} The attachments
 */
const attachmentsOf = (context, msg, body) => {
  /** @type {[MediaInfo | null | undefined, AttachmentKind][]} */
  const media = [
    [body.imageMessage, 'image'],
    [body.videoMessage, 'video'],
    [body.audioMessage, body.audioMessage?.ptt ? 'voice' : 'audio'],
    [body.documentMessage, 'file'],
  ];

  return media.flatMap(([info, kind]) =>
    info ? [attachment(context, msg, info, kind)] : []
  );
};

/**
 * Whether a JID is the bot itself.
 *
 * @param {{ user: string, lid: string }} self - The bot's phone number and LID
 * @param {string} jid - A JID
 * @returns {boolean} True for the bot
 */
const isSelf = (self, jid) => {
  const user = userOf(jid);

  return Boolean(user) && (user === self.user || user === self.lid);
};

/**
 * The message text without a leading @mention of the bot, and whether it
 * mentions the bot.
 *
 * @param {proto.IMessage} body - Unwrapped content
 * @param {proto.IContextInfo | null} context - Its context
 * @param {{ user: string, lid: string }} self - The bot
 * @returns {{ text: string, mentionsBot: boolean }} The text and mention flag
 */
const mentionAndText = (body, context, self) => {
  const mentionsBot = (context?.mentionedJid ?? []).some(jid =>
    isSelf(self, jid)
  );
  const own = [self.user, self.lid].filter(Boolean).join('|');
  const raw = textOf(body).trim();

  return {
    mentionsBot,
    text:
      mentionsBot && own
        ? raw.replace(new RegExp(String.raw`^@(?:${own})\b[\s,:]*`), '')
        : raw,
  };
};

/**
 * Who wrote a message that the sender only forwarded. WhatsApp names no
 * person, only a channel or an AI.
 *
 * @param {proto.IContextInfo | null} info - The message's context
 * @returns {{ from: string | null } | null} The author, or null for the
 * sender's own message
 */
const passedOn = info =>
  info && FORWARD_MARKS.some(mark => info[mark])
    ? {
        from:
          info.forwardedNewsletterMessageInfo?.newsletterName ??
          info.forwardedAiBotMessageInfo?.botName ??
          null,
      }
    : null;

/**
 * In the group a member's message can copy the id of one of the bot's, so only
 * the quoted author counts there.
 *
 * @param {InboundContext} context - Bot and sent messages
 * @param {proto.IContextInfo} info - Context of a message that quotes one
 * @param {string} remote - The chat
 * @returns {boolean} Whether it quotes the bot
 */
const quotesBot = (context, info, remote) =>
  (isDmJid(remote) && context.isSent(String(info.stanzaId))) ||
  isSelf(context.self(), info.participant ?? '');

/**
 * Normalizes a message's content.
 *
 * @param {InboundContext} context - Bot and media download
 * @param {WAMessage} msg - The message
 * @param {Sender} sender - Who sent it
 * @returns {PlatformMessage | null} The message, or null when it carries
 * nothing
 */
const messageOf = (context, msg, sender) => {
  const body = unwrap(msg.message);

  if (!body) {
    return null;
  }

  const key = msg.key ?? {};
  const remote = String(key.remoteJid);
  const info = contextOf(body);
  const quotedId = info?.stanzaId ? String(info.stanzaId) : null;
  const self = context.self();
  const { text, mentionsBot } = mentionAndText(body, info, self);
  const author = passedOn(info);

  return {
    chatKind: isDmJid(remote) ? 'dm' : 'group',
    chatId: remote,
    messageId: String(key.id ?? `${Date.now()}`),
    sender,
    text: author ? '' : text,
    mentionsBot,
    attachments: attachmentsOf(context, msg, body),
    forwarded: author ? [{ ...author, text }] : [],
    quoted:
      info && quotedId
        ? {
            messageId: quotedId,
            text: textOf(unwrap(info.quotedMessage)),
            fromBot: quotesBot(context, info, remote),
          }
        : null,
    at: Number(msg.messageTimestamp ?? 0) * 1000 || Date.now(),
  };
};

/**
 * The sender's app chooses a message's id, so a group member's message can copy
 * one of the bot's: in the group its author must be the bot too.
 *
 * @param {proto.IMessageKey} key - The message reacted to
 * @param {'dm' | 'group'} chatKind - Where
 * @param {{ user: string, lid: string }} self - The bot
 * @returns {boolean} Whether a reaction to it can answer anything
 */
const isAnswerable = (key, chatKind, self) =>
  chatKind === 'dm' || isSelf(self, key.participant ?? '');

/**
 * Normalizes a reaction message.
 *
 * @param {WAMessage} msg - The message
 * @param {proto.Message.IReactionMessage} reaction - Its reaction
 * @param {Sender} sender - Who reacted
 * @param {{ user: string, lid: string }} self - The bot
 * @returns {PlatformReaction | null} The reaction, or null for a removed one
 * and for one in the group to somebody else's message
 */
const reactionOf = (msg, reaction, sender, self) => {
  const remote = String(msg.key?.remoteJid);
  const chatKind = isDmJid(remote) ? 'dm' : 'group';

  if (
    !reaction.text ||
    !reaction.key?.id ||
    !isAnswerable(reaction.key, chatKind, self)
  ) {
    return null;
  }

  return {
    chatKind,
    chatId: remote,
    messageId: String(reaction.key.id),
    sender,
    emoji: String(reaction.text),
    at: Date.now(),
  };
};

/**
 * Who a message is from. Only the address it came from says that, as WhatsApp's
 * servers write it.
 *
 * @param {WAMessage} msg - The message
 * @param {InboundContext} context - Bot, sender resolution and logger
 * @param {boolean} isDm - Whether it came in a private chat
 * @returns {Promise<WhatsAppSender | null>} The sender, or null when it names
 * nobody but the bot
 */
const senderOf = async (msg, context, isDm) => {
  const own = isDm ? msg.key?.remoteJid : msg.key?.participant;
  const platformId = await context.identify(own);

  if (!platformId || isSelf(context.self(), platformId)) {
    context.log.info(
      { chat: isDm ? 'dm' : 'group' },
      'whatsapp message that names no sender ignored'
    );

    return null;
  }

  const address = lidOf(own);
  const isNamed = platformId !== address;
  const lid = address || (isDm ? context.lidFor(platformId) : '');

  return {
    platformId,
    displayName: msg.pushName ?? null,
    ...(lid && isNamed && { lid }),
    ...(!isNamed && !context.isChecked() && { unchecked: true }),
  };
};

/**
 * Use one fresh answer for both the ownership check and the saved proof.
 * @param {PlatformMessage} message - Normalized message with forwarded text separated
 * @param {InboundContext} context - WhatsApp account directory
 * @returns {Promise<Sender>} The sender with current account evidence, when available
 */
const privateLinkSender = async (
  { chatId, chatKind, text, sender },
  context
) => {
  if (chatKind !== 'dm' || !isPhoneJid(chatId)) {
    return sender;
  }
  const command = parseCommand(text);
  if (command?.name !== 'link' || !command.args[0]) {
    return sender;
  }
  const phoneLid = await context.resolveDmAccount(chatId);
  return phoneLid ? { ...sender, lid: phoneLid, phoneLid } : sender;
};

/**
 * Normalizes an inbound message from a person in the group or a private chat.
 *
 * @param {WAMessage} msg - The message
 * @param {InboundContext} context - Group, bot, sender resolution and media
 * download
 * @returns {Promise<InboundEvent | null>} The event to emit, or null when it is
 * ignored
 */
export const normalizeInbound = async (msg, context) => {
  const key = msg.key ?? {};
  const remote = String(key.remoteJid ?? '');

  if (key.fromMe || !remote) {
    return null;
  }

  const isDm = isDmJid(remote);

  if (!isDm && remote !== context.group) {
    return null;
  }

  const sender = await senderOf(msg, context, isDm);

  if (!sender) {
    return null;
  }

  const reaction = msg.message?.reactionMessage;

  if (reaction) {
    const payload = reactionOf(msg, reaction, sender, context.self());

    return payload && { event: 'reaction', payload };
  }

  const payload = messageOf(context, msg, sender);

  if (!payload) {
    return null;
  }

  payload.sender = await privateLinkSender(payload, context);
  return { event: 'message', payload };
};
