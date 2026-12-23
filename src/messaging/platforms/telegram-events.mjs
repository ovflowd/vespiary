import { invalid, unavailable } from '#core/errors.mjs';

import { MAX_DOWNLOAD_BYTES } from '../constants.mjs';
import { fetchLimited } from './download.mjs';

/** @import { Bot } from 'grammy' */
/**
 * @import {
 *   Message,
 *   MessageEntity,
 *   MessageReactionUpdated,
 *   User,
 * } from 'grammy/types'
 */
/**
 * @import {
 *   PlatformAttachment,
 *   PlatformMessage,
 *   PlatformReaction,
 * } from '../types.d.ts'
 */

const TOO_BIG = 'Telegram bots cannot download files over 20 MB';
const TOO_BIG_ERROR = /too big/i;
const HTML_TAG = /<[^>]+>/g;

/** @typedef {{ id: number, username: string }} BotAccount */

/**
 * @typedef {object} FileSource
 * @property {() => Bot | null} bot - The running bot
 * @property {string} token - Bot token, part of file URLs
 * @property {string} apiRoot - Bot API root
 */

/**
 * Where a forwarded message comes from. Its fields depend on its type, and Bot
 * API servers before 7.0 send the `forward_*` ones instead of `forward_origin`,
 * so one flat shape fits better than the union.
 *
 * @typedef {object} ForwardFields
 * @property {{ sender_user?: User, sender_user_name?: string, sender_chat?: { title?: string }, chat?: { title?: string } }} [forward_origin]
 * - Its origin
 * @property {number} [forward_date] - When it was first sent
 * @property {User} [forward_from] - Who sent it
 * @property {string} [forward_sender_name] - Who sent it, for a hidden account
 * @property {{ title?: string }} [forward_from_chat] - The chat it was sent in
 */

/** @typedef {{ file_id: string, file_size?: number, mime_type?: string, file_name?: string }} TelegramFile */

/**
 * A message id that also carries its chat, since Telegram numbers messages per
 * chat.
 *
 * @param {string | number} chatId - Chat id
 * @param {number} messageId - Message number in the chat
 * @returns {string} `chat:message`
 */
export const encodeId = (chatId, messageId) => `${chatId}:${messageId}`;

/**
 * Splits an id made by `encodeId`.
 *
 * @param {string} id - `chat:message`
 * @returns {{ chatId: string, messageId: number }} Its parts
 */
export const decodeId = id => {
  const at = id.lastIndexOf(':');

  return { chatId: id.slice(0, at), messageId: Number(id.slice(at + 1)) };
};

/**
 * A user's name for people: first and last name, else the @username.
 *
 * @param {User | undefined} user - The user
 * @returns {string | null} The name, or null
 */
export const displayName = user =>
  [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
  (user?.username ? `@${user.username}` : null);

/**
 * HTML stripped to plain text, for when Telegram rejects the markup.
 *
 * @param {string} html - Telegram HTML
 * @returns {string} The plain text
 */
export const plain = html =>
  html
    .replaceAll(HTML_TAG, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');

/**
 * The Bot API error code of a failure.
 *
 * @param {unknown} error - Anything thrown
 * @returns {number} The code, or 0
 */
export const errorCode = error =>
  Number(/** @type {{ error_code?: unknown }} */ (error)?.error_code ?? 0);

/**
 * Downloads a file through getFile, which refuses files over 20 MB.
 *
 * @param {FileSource} source - Bot, token and API root
 * @param {TelegramFile} file - The file
 * @param {number} maxBytes - Size cap
 * @returns {Promise<Buffer>} The content
 */
const download = async (source, file, maxBytes) => {
  if (
    typeof file.file_size === 'number' &&
    file.file_size > MAX_DOWNLOAD_BYTES
  ) {
    throw invalid(TOO_BIG);
  }

  const bot = source.bot();

  if (!bot) {
    throw unavailable('telegram channel is not running');
  }

  let info;

  try {
    info = await bot.api.getFile(file.file_id);
  } catch (error) {
    if (
      errorCode(error) === 400 &&
      TOO_BIG_ERROR.test(String(/** @type {Error} */ (error).message))
    ) {
      throw invalid(TOO_BIG);
    }

    throw error;
  }

  if (!info.file_path) {
    throw invalid(TOO_BIG);
  }

  return fetchLimited(
    `${source.apiRoot}/file/bot${source.token}/${info.file_path}`,
    { maxBytes }
  );
};

/**
 * A Telegram file as an attachment.
 *
 * @param {FileSource} source - Bot, token and API root
 * @param {TelegramFile} file - The file
 * @param {{ kind: PlatformAttachment['kind'], mime?: string }} type - Kind, and
 * the MIME type when Telegram omits it
 * @returns {PlatformAttachment} The attachment
 */
const attachment = (source, file, { kind, mime }) => ({
  kind,
  mime: mime ?? file.mime_type ?? null,
  size: typeof file.file_size === 'number' ? file.file_size : null,
  name: file.file_name ?? null,
  /**
   * Downloads the file through the Bot API, refusing it past `maxBytes`.
   *
   * @param {number} maxBytes - Size cap
   * @returns {Promise<Buffer>} The content
   */
  download: maxBytes => download(source, file, maxBytes),
});

/**
 * Every file a message carries (the largest size of a photo).
 *
 * @param {FileSource} source - Bot, token and API root
 * @param {Message} message - The message
 * @returns {PlatformAttachment[]} The attachments
 */
const attachmentsOf = (source, message) => {
  /** @type {[TelegramFile | undefined, PlatformAttachment['kind'], string?][]} */
  const files = [
    [message.document, 'file'],
    [message.photo?.at(-1), 'image', 'image/jpeg'],
    [message.voice, 'voice'],
    [message.audio, 'audio'],
    [message.video, 'video'],
    [message.video_note, 'video', 'video/mp4'],
  ];

  return files.flatMap(([file, kind, mime]) =>
    file ? [attachment(source, file, { kind, mime })] : []
  );
};

/**
 * Whether one of the message's entities mentions the bot.
 *
 * @param {string} text - The message text
 * @param {MessageEntity[]} entities - Its entities
 * @param {BotAccount} me - The bot
 * @returns {boolean} True when the bot is mentioned
 */
const mentionsOf = (text, entities, me) =>
  entities.some(entity => {
    if (entity.type === 'text_mention') {
      return entity.user?.id === me.id;
    }

    const piece = text.slice(entity.offset, entity.offset + entity.length);

    return (
      entity.type === 'mention' &&
      piece.toLowerCase() === `@${me.username.toLowerCase()}`
    );
  });

/**
 * The message text with a leading @mention of the bot removed, and whether the
 * bot is mentioned.
 *
 * @param {Message} message - The message
 * @param {BotAccount | null} me - The bot, once known
 * @returns {{ text: string, mentionsBot: boolean }} The text and mention flag
 */
const textOf = (message, me) => {
  const text = String(message.text ?? message.caption ?? '');

  if (!me) {
    return { text, mentionsBot: false };
  }

  const entities = message.entities ?? message.caption_entities ?? [];
  const leading = new RegExp(String.raw`^\s*@${me.username}\b[\s,:]*`, 'i');

  return {
    text: text.replace(leading, ''),
    mentionsBot: mentionsOf(text, entities, me),
  };
};

/**
 * Who wrote a message that the sender only passed on: a forwarded one, or one
 * sent through an inline bot, whose text is that bot's.
 *
 * @param {Message} message - The message
 * @returns {{ from: string | null } | null} The author as Telegram names them,
 * or null for the sender's own message
 */
const passedOn = message => {
  const fields = /** @type {ForwardFields} */ (message);
  const bot = message.via_bot;

  if (!fields.forward_origin && !fields.forward_date && !bot) {
    return null;
  }

  const origin = fields.forward_origin ?? {
    sender_user: fields.forward_from,
    sender_user_name: fields.forward_sender_name,
    sender_chat: fields.forward_from_chat,
  };

  return {
    from:
      displayName(origin.sender_user) ??
      origin.sender_user_name ??
      (origin.sender_chat ?? origin.chat)?.title ??
      displayName(bot),
  };
};

/**
 * Normalizes a Telegram message.
 *
 * @param {Message & { from: User }} message - The message, from a person
 * @param {{ me: BotAccount | null, source: FileSource }} context - The bot and
 * file access
 * @returns {PlatformMessage} The platform-neutral message
 */
export const normalizeMessage = (message, { me, source }) => {
  const reply = message.reply_to_message;
  const chatId = message.chat.id;
  const { text, mentionsBot } = textOf(message, me);
  const author = passedOn(message);

  return {
    chatKind: message.chat.type === 'private' ? 'dm' : 'group',
    chatId: String(chatId),
    messageId: encodeId(chatId, message.message_id),
    sender: {
      platformId: String(message.from.id),
      displayName: displayName(message.from),
      username: message.from.username ?? null,
    },
    text: author ? '' : text,
    mentionsBot,
    attachments: attachmentsOf(source, message),
    forwarded: author ? [{ ...author, text }] : [],
    quoted: reply
      ? {
          messageId: encodeId(chatId, reply.message_id),
          text: String(reply.text ?? reply.caption ?? ''),
          fromBot: Boolean(me && reply.from?.id === me.id),
        }
      : null,
    at: Number(message.date ?? 0) * 1000 || Date.now(),
  };
};

/**
 * The emoji a reaction update adds, if any.
 *
 * @param {MessageReactionUpdated} reaction - The update
 * @returns {string | undefined} The first added emoji
 */
const addedEmoji = reaction => {
  const before = new Set(
    (reaction.old_reaction ?? []).map(item =>
      item.type === 'emoji' ? item.emoji : ''
    )
  );

  for (const item of reaction.new_reaction ?? []) {
    if (item.type === 'emoji' && !before.has(item.emoji)) {
      return item.emoji;
    }
  }

  return undefined;
};

/**
 * Normalizes a reaction update that adds an emoji.
 *
 * @param {MessageReactionUpdated & { user: User }} reaction - The update, from
 * a person
 * @returns {PlatformReaction | null} The reaction, or null when nothing was
 * added
 */
export const normalizeReaction = reaction => {
  const emoji = addedEmoji(reaction);

  if (!emoji) {
    return null;
  }

  return {
    chatKind: reaction.chat.type === 'private' ? 'dm' : 'group',
    chatId: String(reaction.chat.id),
    messageId: encodeId(reaction.chat.id, reaction.message_id),
    sender: {
      platformId: String(reaction.user.id),
      displayName: displayName(reaction.user),
    },
    emoji,
    at: Number(reaction.date ?? 0) * 1000 || Date.now(),
  };
};
