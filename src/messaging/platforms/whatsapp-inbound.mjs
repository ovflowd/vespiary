import { readLimited } from './download.mjs';
import { contextOf, isDmJid, textOf, unwrap, userOf } from './whatsapp-jid.mjs';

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
 * @property {(candidates: (string | null | undefined)[]) => Promise<string>}
 * phoneOf - Resolves a sender's phone
 * @property {(messageId: string) => boolean} isSent - Whether the bot sent a
 * message
 * @property {(msg: WAMessage) => Promise<AsyncIterable<Uint8Array>>} download
 * - Streams a message's media
 * @property {Logger} log - Logger
 */

/** @typedef {{ event: 'message', payload: PlatformMessage } | { event: 'reaction', payload: PlatformReaction }} InboundEvent */
/** @typedef {{ mimetype?: string | null, fileLength?: number | Long | null, fileName?: string | null }} MediaInfo */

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

  return {
    chatKind: isDmJid(remote) ? 'dm' : 'group',
    chatId: remote,
    messageId: String(key.id ?? `${Date.now()}`),
    sender,
    ...mentionAndText(body, info, self),
    attachments: attachmentsOf(context, msg, body),
    quoted:
      info && quotedId
        ? {
            messageId: quotedId,
            text: textOf(unwrap(info.quotedMessage)),
            fromBot:
              context.isSent(quotedId) || isSelf(self, info.participant ?? ''),
          }
        : null,
    at: Number(msg.messageTimestamp ?? 0) * 1000 || Date.now(),
  };
};

/**
 * Normalizes a reaction message.
 *
 * @param {WAMessage} msg - The message
 * @param {proto.Message.IReactionMessage} reaction - Its reaction
 * @param {Sender} sender - Who reacted
 * @returns {PlatformReaction | null} The reaction, or null for a removed one
 */
const reactionOf = (msg, reaction, sender) => {
  if (!reaction.text || !reaction.key?.id) {
    return null;
  }

  const remote = String(msg.key?.remoteJid);

  return {
    chatKind: isDmJid(remote) ? 'dm' : 'group',
    chatId: remote,
    messageId: String(reaction.key.id),
    sender,
    emoji: String(reaction.text),
    at: Date.now(),
  };
};

/**
 * Normalizes an inbound message from a person in the group or a private chat.
 * Senders whose phone number nothing knows are ignored: a LID is not a phone
 * number.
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

  const phone = await context.phoneOf(
    isDm ? [key.remoteJidAlt, remote] : [key.participantAlt, key.participant]
  );

  if (!phone) {
    context.log.info(
      { chat: isDm ? 'dm' : 'group' },
      'whatsapp sender without a known phone number ignored'
    );

    return null;
  }

  const sender = { platformId: phone, displayName: msg.pushName ?? null };
  const reaction = msg.message?.reactionMessage;

  if (reaction) {
    const payload = reactionOf(msg, reaction, sender);

    return payload && { event: 'reaction', payload };
  }

  const payload = messageOf(context, msg, sender);

  return payload && { event: 'message', payload };
};
