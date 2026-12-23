import { fetchLimited } from './download.mjs';

/**
 * @import {
 *   Message,
 *   MessageReaction,
 *   PartialMessageReaction,
 *   PartialUser,
 *   User,
 * } from 'discord.js'
 */
/** @import { Logger } from 'pino' */
/**
 * @import {
 *   AttachmentKind,
 *   PlatformAttachment,
 *   PlatformMessage,
 *   PlatformReaction,
 * } from '../types.d.ts'
 */

/**
 * discord.js' `MessageReferenceType.Forward`; the library is loaded only when a
 * channel uses it.
 */
const FORWARD = 1;

/**
 * The attachment kind of a MIME type.
 *
 * @param {string} contentType - MIME type, possibly empty
 * @returns {AttachmentKind} The kind
 */
const kindOf = contentType => {
  if (contentType.startsWith('image/')) {
    return 'image';
  }

  if (contentType.startsWith('audio/')) {
    return 'audio';
  }

  if (contentType.startsWith('video/')) {
    return 'video';
  }

  return 'file';
};

/**
 * The files a message carries; the audio of a voice message is a voice note.
 *
 * @param {Pick<Message, 'attachments'>} message - The message
 * @param {boolean} voice - Whether Discord flagged it as a voice message
 * @returns {PlatformAttachment[]} The attachments
 */
const attachmentsOf = (message, voice) =>
  [...(message.attachments?.values?.() ?? [])].map(item => {
    const contentType = String(item.contentType ?? '');

    return {
      kind:
        voice && contentType.startsWith('audio/')
          ? 'voice'
          : kindOf(contentType),
      mime: contentType || null,
      size: typeof item.size === 'number' ? item.size : null,
      name: item.name ?? null,
      /**
       * Downloads the file from Discord's CDN.
       *
       * @param {number} maxBytes - Size cap
       * @returns {Promise<Buffer>} The content
       */
      download: maxBytes => fetchLimited(item.url, { maxBytes }),
    };
  });

/**
 * The message a reply quotes: fetched for its text, else known only by id.
 *
 * @param {Message} message - The reply
 * @param {{ botId: string, isSent: (id: string) => boolean, log: Logger }}
 * context - The bot, its sent ids and a logger
 * @returns {Promise<PlatformMessage['quoted']>} The quote, or null when the
 * message replies to nothing or forwards one
 */
const quotedOf = async (message, { botId, isSent, log }) => {
  const id = message.reference?.messageId;

  if (!id || message.reference?.type === FORWARD) {
    return null;
  }

  try {
    const referenced = await message.fetchReference();

    return {
      messageId: referenced.id,
      text: String(referenced.content ?? ''),
      fromBot: referenced.author?.id === botId,
    };
  } catch (error) {
    log.debug({ err: error }, 'discord reference not available');

    return { messageId: id, text: '', fromBot: isSent(id) };
  }
};

/**
 * Normalizes a Discord message.
 *
 * @param {Message} message - The message, from a person
 * @param
 * {{ botId: string, voice: boolean, isSent: (id: string) => boolean, log: Logger }}
 * context - The bot, the voice flag, its sent ids and a logger
 * @returns {Promise<PlatformMessage>} The platform-neutral message
 */
export const normalizeMessage = async (message, context) => {
  const { botId } = context;
  const leadingMention = new RegExp(String.raw`^\s*<@!?${botId}>[\s,:]*`);
  const quoted = await quotedOf(message, context);
  // Discord sends what a forwarded message held, not who wrote it.
  const snapshots = [...(message.messageSnapshots?.values?.() ?? [])];

  return {
    chatKind: message.guildId ? 'group' : 'dm',
    chatId: message.channelId,
    messageId: message.id,
    sender: {
      platformId: message.author.id,
      displayName:
        message.member?.displayName ??
        message.author.globalName ??
        message.author.username ??
        null,
      username: message.author.username ?? null,
    },
    text: String(message.content ?? '').replace(leadingMention, ''),
    attachments: [message, ...snapshots].flatMap(item =>
      attachmentsOf(item, context.voice)
    ),
    forwarded: snapshots.map(({ content }) => ({
      from: null,
      text: String(content ?? ''),
    })),
    quoted,
    mentionsBot: Boolean(message.mentions?.users?.has?.(botId)),
    at: Number(message.createdTimestamp ?? Date.now()),
  };
};

/**
 * Normalizes a reaction, fetching it first when Discord sent only a partial.
 *
 * @param {MessageReaction | PartialMessageReaction} reaction - The reaction
 * @param {User | PartialUser} user - Who reacted
 * @param {string | null} group - The channel's group; reactions elsewhere are
 * ignored
 * @returns {Promise<PlatformReaction | null>} The reaction, or null when it is
 * not for this channel
 */
export const normalizeReaction = async (reaction, user, group) => {
  let full = reaction;

  if (reaction.partial) {
    full = await reaction.fetch();
  }

  const { message } = full;
  const isDm = !message.guildId;
  const emoji = full.emoji?.name;

  if ((!isDm && message.channelId !== group) || !emoji) {
    return null;
  }

  return {
    chatKind: isDm ? 'dm' : 'group',
    chatId: message.channelId,
    messageId: message.id,
    sender: {
      platformId: user.id,
      displayName: user.globalName ?? user.username ?? null,
    },
    emoji,
    at: Date.now(),
  };
};
