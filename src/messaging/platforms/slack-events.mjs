import { invalid, unavailable } from '#core/errors.mjs';
import { isVendorUrl } from '#core/net.mjs';

import { fetchLimited } from './download.mjs';

/** @import { ReactionAddedEvent } from '@slack/types' */
/**
 * @import {
 *   AttachmentKind,
 *   PlatformAttachment,
 *   PlatformMessage,
 *   PlatformReaction,
 * } from '../types.d.ts'
 */

/** @typedef {{ mimetype?: string, subtype?: string, size?: number, name?: string, is_external?: boolean, url_private?: string, url_private_download?: string }} SlackFile */

/**
 * The fields read from a message event. Bolt types each subtype as its own
 * shape, and this adapter filters subtypes at run time, so one flat shape fits
 * better than narrowing the union.
 *
 * @typedef {object} SlackMessage
 * @property {string} [subtype] - Message subtype
 * @property {string} [bot_id] - Set on bot posts
 * @property {string} [user] - Author
 * @property {string} channel - Channel id
 * @property {string} [channel_type] - `im` for a DM
 * @property {string} [text] - Message text
 * @property {string} ts - Timestamp, the message id
 * @property {string} [thread_ts] - Thread root timestamp
 * @property {string} [parent_user_id] - Author of the thread root
 * @property {SlackFile[]} [files] - Shared files
 * @property {SlackAttachment[]} [attachments] - Shared messages and previews
 */

/**
 * What Slack attaches to a message: another message the person shared, or the
 * preview of a link, which nobody passed on.
 *
 * @typedef {{ is_share?: boolean, is_msg_unfurl?: boolean, author_name?: string, text?: string, fallback?: string }} SlackAttachment
 */

/**
 * @typedef {object} BotContext
 * @property {string | null} botUserId - The bot's user id, once known
 * @property {string} botToken - Bot token, needed to download files
 * @property {string | null} group - The channel's group
 * @property {(root: string) => boolean} isBotThread - Whether the bot posted or
 * answered in a thread
 */

/** Slack names reactions by emoji, not by character. */
const REACTION_EMOJI = new Map([
  ['+1', '👍'],
  ['thumbsup', '👍'],
  ['-1', '👎'],
  ['thumbsdown', '👎'],
]);
/**
 * Message subtypes that are a person writing; edits, joins, bot posts and the
 * like are ignored.
 */
const PERSON_SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast']);

/** Where Slack serves the files it hosts: the only hosts sent the bot token. */
const FILE_HOSTS = Object.freeze(['files.slack.com']);

/**
 * A message id that also carries its channel, since Slack numbers messages per
 * channel.
 *
 * @param {string} chatId - Channel id
 * @param {string} ts - Message timestamp
 * @returns {string} `channel:ts`
 */
export const encodeId = (chatId, ts) => `${chatId}:${ts}`;

/**
 * Splits an id made by `encodeId`.
 *
 * @param {string} id - `channel:ts`
 * @returns {{ chatId: string, ts: string }} Its parts
 */
export const decodeId = id => {
  const at = id.indexOf(':');

  return { chatId: id.slice(0, at), ts: id.slice(at + 1) };
};

/**
 * The Slack API error code of a failure.
 *
 * @param {unknown} error - Anything thrown
 * @returns {string} The code, or an empty string
 */
export const slackError = error =>
  String(
    /** @type {{ data?: { error?: unknown } }} */ (error)?.data?.error ?? ''
  );

/**
 * The attachment kind of a Slack file; audio clips recorded in Slack are voice
 * notes.
 *
 * @param {SlackFile} file - The file
 * @returns {AttachmentKind} The kind
 */
const kindOf = file => {
  const mime = String(file.mimetype ?? '');

  if (file.subtype === 'slack_audio') {
    return 'voice';
  }

  for (const kind of /** @type {const} */ (['image', 'audio', 'video'])) {
    if (mime.startsWith(`${kind}/`)) {
      return kind;
    }
  }

  return 'file';
};

/**
 * The address of a file that Slack hosts. Any other file is refused.
 *
 * @param {SlackFile} file - The file
 * @returns {string} The address, safe to send the bot token to
 */
const hostedUrl = file => {
  const url = URL.parse(file.url_private_download ?? file.url_private ?? '');

  if (!url) {
    throw unavailable('slack gave no address for the file');
  }

  if (file.is_external || !isVendorUrl(url, FILE_HOSTS, { exact: true })) {
    throw invalid('stored outside Slack; upload the file itself instead');
  }

  return url.href;
};

/**
 * A Slack file as an attachment.
 *
 * @param {SlackFile} file - The file
 * @param {string} botToken - Bot token, sent with the download
 * @returns {PlatformAttachment} The attachment
 */
const attachmentOf = (file, botToken) => ({
  kind: kindOf(file),
  mime: file.mimetype || null,
  size: typeof file.size === 'number' ? file.size : null,
  name: file.name ?? null,
  /**
   * Downloads the file with the bot token, refusing one stored elsewhere.
   *
   * @param {number} maxBytes - Size cap
   * @returns {Promise<Buffer>} The content
   */
  download: async maxBytes =>
    fetchLimited(hostedUrl(file), {
      maxBytes,
      headers: { authorization: `Bearer ${botToken}` },
    }),
});

/**
 * Whether a message event is a person writing in the group or a DM.
 *
 * @param {SlackMessage} event - The event
 * @param {BotContext} context - The bot and its group
 * @returns {boolean} True when it should be emitted
 */
export const isPersonMessage = (event, { botUserId, group }) => {
  if (
    !PERSON_SUBTYPES.has(event.subtype) ||
    event.bot_id ||
    !event.user ||
    event.user === botUserId
  ) {
    return false;
  }

  return event.channel_type === 'im' || event.channel === group;
};

/**
 * The thread root a message replies under, quoted. The bot answers a group
 * message in a thread under it, so the root is usually the person's own
 * message: it counts as the bot's when the bot posted or answered in that
 * thread.
 *
 * @param {SlackMessage} event - The event
 * @param {BotContext} context - The bot
 * @returns {PlatformMessage['quoted']} The quote, or null outside a thread
 */
const quotedOf = (event, { botUserId, isBotThread }) => {
  if (!event.thread_ts || event.thread_ts === event.ts) {
    return null;
  }

  const root = encodeId(event.channel, event.thread_ts);

  return {
    messageId: root,
    text: '',
    fromBot:
      Boolean(botUserId && event.parent_user_id === botUserId) ||
      isBotThread(root),
  };
};

/**
 * A message's text as the person typed it: Slack wraps links in angle brackets
 * and escapes `&`, `<` and `>`. It also links bare names such as `build.sh`,
 * which stay as they are. Links come first, or a typed `<https://...>` would
 * lose its brackets too.
 *
 * @param {string} text - Slack mrkdwn
 * @returns {string} The text
 */
const typedText = text =>
  text
    .replaceAll(/<https?:\/\/([^|>]+)\|\1>/g, '$1')
    .replaceAll(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, '$1')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

/**
 * The messages a person shared, next to what they wrote themselves.
 *
 * @param {SlackMessage} event - The event
 * @returns {PlatformMessage['forwarded']} The messages
 */
const forwardedOf = event =>
  (event.attachments ?? [])
    .filter(item => item.is_share || item.is_msg_unfurl)
    .map(item => ({
      from: item.author_name || null,
      text: typedText(String(item.text || item.fallback || '').slice(0, 8000)),
    }));

/**
 * Normalizes a person's message event.
 *
 * @param {SlackMessage & { user: string }} event - The event
 * @param {BotContext} context - The bot
 * @returns {PlatformMessage} The platform-neutral message
 */
export const normalizeMessage = (event, context) => {
  const { botUserId } = context;
  const raw = String(event.text ?? '');
  const mention = botUserId ? `<@${botUserId}>` : null;

  return {
    chatKind: event.channel_type === 'im' ? 'dm' : 'group',
    chatId: event.channel,
    messageId: encodeId(event.channel, event.ts),
    sender: { platformId: event.user, displayName: null },
    text: typedText(
      mention
        ? raw.replace(new RegExp(String.raw`^\s*${mention}[\s,:]*`), '')
        : raw
    ),
    attachments: (event.files ?? []).map(file =>
      attachmentOf(file, context.botToken)
    ),
    forwarded: forwardedOf(event),
    quoted: quotedOf(event, context),
    mentionsBot: Boolean(mention && raw.includes(mention)),
    at: Math.round(Number(event.ts) * 1000) || Date.now(),
  };
};

/**
 * Normalizes a reaction a person added to a message in the group or a DM; only
 * approval answers are passed on.
 *
 * @param {ReactionAddedEvent} event - The event
 * @param {BotContext} context - The bot and its group
 * @returns {PlatformReaction | null} The reaction, or null when it is ignored
 */
export const normalizeReaction = (event, { botUserId, group }) => {
  if (
    !event.user ||
    event.user === botUserId ||
    event.item?.type !== 'message'
  ) {
    return null;
  }

  const emoji = REACTION_EMOJI.get(String(event.reaction).split('::')[0] ?? '');
  const chatId = String(event.item.channel);
  const isDm = chatId.startsWith('D');

  if (!emoji || (!isDm && chatId !== group)) {
    return null;
  }

  return {
    chatKind: isDm ? 'dm' : 'group',
    chatId,
    messageId: encodeId(chatId, event.item.ts),
    sender: { platformId: event.user, displayName: null },
    emoji,
    at: Date.now(),
  };
};
