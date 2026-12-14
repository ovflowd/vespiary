import { forbidden, invalid, unavailable } from "../../core/errors.js";
import { createPlatformState } from "./base.js";
import { fetchLimited } from "./download.js";

/** @import { Bot, BotError, Context } from 'grammy' */
/** @import { Chat, ChatMember, Message, MessageReactionUpdated, User } from 'grammy/types' */
/** @import { Platform, PlatformOptions, PlatformAttachment, PlatformMessage, GroupInfo } from '../model.js' */

const API_ROOT = "https://api.telegram.org";
const ALLOWED_UPDATES = /** @type {const} */ (["message", "message_reaction", "my_chat_member"]);
/** Bots may only react with Telegram's fixed set; "received" becomes 👀 there. */
const REACTION_MAP = Object.freeze({ "\u{1F4E8}": "\u{1F440}" });
const ALLOWED_REACTIONS = new Set(["\u{1F44D}", "\u{1F44E}", "\u{1F440}", "\u{1F44C}", "\u{1F525}", "\u{1F389}"]);
/** The Bot API serves files up to 20 MB; getFile refuses bigger ones. */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const TOO_BIG = "Telegram bots cannot download files over 20 MB";

/**
 * @param {string | number} chatId
 * @param {number} messageId
 */
const encodeId = (chatId, messageId) => `${chatId}:${messageId}`;

/** @param {string} id */
function decodeId(id) {
  const at = id.lastIndexOf(":");
  return { chatId: id.slice(0, at), messageId: Number(id.slice(at + 1)) };
}

/** @param {User | undefined} user */
const displayName = (user) =>
  [user?.first_name, user?.last_name].filter(Boolean).join(" ") || (user?.username ? `@${user.username}` : null);

/** @param {string} html */
const plain = (html) =>
  html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");

/** @param {unknown} error */
const errorCode = (error) => Number(/** @type {{ error_code?: unknown }} */ (error)?.error_code ?? 0);

/**
 * Telegram through grammY, long polling (no public URL). The bot must be a member of the group; reactions need it to
 * be an administrator, and private chats need the person to have started the bot once.
 * @param {PlatformOptions} options
 * @returns {Platform}
 */
export function createPlatform({ channel, secrets, kv, log, lib }) {
  const state = createPlatformState();
  const token = secrets.botToken ?? "";
  const apiRoot = String(channel.options?.apiRoot ?? API_ROOT);
  /** @type {Bot | null} */
  let bot = null;
  /** @type {{ id: number, username: string } | null} */
  let me = null;

  /**
   * @param {{ file_id: string, file_size?: number, mime_type?: string, file_name?: string }} file
   * @param {PlatformAttachment['kind']} kind
   * @param {string | null} mime
   * @param {string | null} name
   * @returns {PlatformAttachment}
   */
  const attachment = (file, kind, mime, name) => ({
    kind,
    mime: mime ?? file.mime_type ?? null,
    size: typeof file.file_size === "number" ? file.file_size : null,
    name: name ?? file.file_name ?? null,
    async download(maxBytes) {
      if (typeof file.file_size === "number" && file.file_size > MAX_DOWNLOAD_BYTES) throw invalid(TOO_BIG);
      if (!bot) throw unavailable("telegram channel is not running");
      let info;
      try {
        info = await bot.api.getFile(file.file_id);
      } catch (error) {
        if (errorCode(error) === 400 && /too big/i.test(String(/** @type {Error} */ (error).message))) {
          throw invalid(TOO_BIG);
        }
        throw error;
      }
      if (!info.file_path) throw invalid(TOO_BIG);
      return fetchLimited(`${apiRoot}/file/bot${token}/${info.file_path}`, { maxBytes });
    },
  });

  /** @param {Message} message */
  const attachmentsOf = (message) => {
    /** @type {PlatformAttachment[]} */
    const out = [];
    if (message.document) out.push(attachment(message.document, "file", null, null));
    const photo = message.photo?.at(-1);
    if (photo) out.push(attachment(photo, "image", "image/jpeg", null));
    if (message.voice) out.push(attachment(message.voice, "voice", null, null));
    if (message.audio) out.push(attachment(message.audio, "audio", null, null));
    if (message.video) out.push(attachment(message.video, "video", null, null));
    if (message.video_note) out.push(attachment(message.video_note, "video", "video/mp4", null));
    return out;
  };

  /** @param {Chat} chat */
  const recordChat = async (chat) => {
    if (chat.type === "private") return;
    const stored = await kv.get("chats");
    const chats = stored ?? {};
    const name = chat.title || String(chat.id);
    if (chats[chat.id]?.name === name) return;
    chats[chat.id] = { name, type: chat.type };
    await kv.set("chats", chats);
  };

  /** @param {Message} message */
  const onMessage = async (message) => {
    if (!message?.from || message.from.is_bot) return;
    const isDm = message.chat.type === "private";
    if (!isDm) await recordChat(message.chat);
    if (!isDm && String(message.chat.id) !== channel.group) return;
    if (message.migrate_to_chat_id) {
      log.warn(
        { channel: channel.id, newGroup: String(message.migrate_to_chat_id) },
        "the Telegram group became a supergroup with a new id: point the channel at it with `vespiary messaging use-group`",
      );
      return;
    }
    let text = String(message.text ?? message.caption ?? "");
    const entities = message.entities ?? message.caption_entities ?? [];
    let mentionsBot = false;
    for (const entity of entities) {
      const piece = text.slice(entity.offset, entity.offset + entity.length);
      if (entity.type === "mention" && me && piece.toLowerCase() === `@${me.username.toLowerCase()}`) {
        mentionsBot = true;
      }
      if (entity.type === "text_mention" && me && entity.user?.id === me.id) mentionsBot = true;
    }
    if (me) text = text.replace(new RegExp(`^\\s*@${me.username}\\b[\\s,:]*`, "i"), "");
    const reply = message.reply_to_message;
    /** @type {PlatformMessage} */
    const payload = {
      chatKind: isDm ? "dm" : "group",
      chatId: String(message.chat.id),
      messageId: encodeId(message.chat.id, message.message_id),
      sender: { platformId: String(message.from.id), displayName: displayName(message.from) },
      text,
      attachments: attachmentsOf(message),
      quoted: reply
        ? {
            messageId: encodeId(message.chat.id, reply.message_id),
            text: String(reply.text ?? reply.caption ?? ""),
            fromBot: Boolean(me && reply.from?.id === me.id),
          }
        : null,
      mentionsBot,
      at: Number(message.date ?? 0) * 1000 || Date.now(),
    };
    state.emit("message", payload);
  };

  /** @param {MessageReactionUpdated} reaction */
  const onReaction = (reaction) => {
    if (!reaction?.user || reaction.user.is_bot) return;
    const isDm = reaction.chat.type === "private";
    if (!isDm && String(reaction.chat.id) !== channel.group) return;
    const before = new Set((reaction.old_reaction ?? []).map((item) => (item.type === "emoji" ? item.emoji : "")));
    const added = (reaction.new_reaction ?? []).flatMap((item) =>
      item.type === "emoji" && !before.has(item.emoji) ? [item.emoji] : [],
    )[0];
    if (!added) return;
    state.emit("reaction", {
      chatKind: isDm ? "dm" : "group",
      chatId: String(reaction.chat.id),
      messageId: encodeId(reaction.chat.id, reaction.message_id),
      sender: { platformId: String(reaction.user.id), displayName: displayName(reaction.user) },
      emoji: added,
      at: Number(reaction.date ?? 0) * 1000 || Date.now(),
    });
  };

  /**
   * HTML first; if Telegram rejects the markup, the same text goes out plain rather than not at all.
   * @param {string} chatId
   * @param {string} text
   * @param {Record<string, unknown>} [extra]
   */
  const send = async (chatId, text, extra = {}) => {
    if (!bot) throw unavailable("telegram channel is not running");
    try {
      const sent = await bot.api.sendMessage(chatId, text, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...extra,
      });
      return encodeId(chatId, sent.message_id);
    } catch (error) {
      if (errorCode(error) === 403) throw forbidden("Telegram refused the chat (the person has not started the bot)");
      if (errorCode(error) !== 400 || !/parse entities/i.test(String(/** @type {Error} */ (error).message))) {
        throw error;
      }
      const sent = await bot.api.sendMessage(chatId, plain(text), extra);
      return encodeId(chatId, sent.message_id);
    }
  };

  return {
    platform: "telegram",
    capabilities: { reactions: true, pairing: false, members: true },
    on: state.on,
    status: state.status,

    async start() {
      let library = lib;
      if (!library) library = await import("grammy");
      state.setStatus("connecting");
      /** @type {Bot} */
      const created = new library.Bot(token);
      bot = created;
      created.catch((/** @type {BotError} */ error) =>
        log.warn({ err: error.error ?? error }, "telegram update failed"),
      );
      created.use(async (/** @type {Context} */ ctx) => {
        const update = ctx.update;
        if (update.message) await onMessage(update.message);
        else if (update.message_reaction) onReaction(update.message_reaction);
        else if (update.my_chat_member) await recordChat(update.my_chat_member.chat);
      });
      try {
        await created.init();
      } catch (error) {
        // 401 is a well-formed token Telegram does not know; a malformed one answers 404.
        const code = errorCode(error);
        state.setStatus(
          "error",
          code === 401 || code === 404 ? "invalid bot token (check it with @BotFather)" : String(error),
        );
        bot = null;
        return;
      }
      const account = { id: created.botInfo.id, username: created.botInfo.username ?? String(created.botInfo.id) };
      me = account;
      state.setAccount(`@${account.username}`);
      const polling = created.start({
        allowed_updates: ALLOWED_UPDATES,
        drop_pending_updates: false,
        onStart: () => state.setStatus("connected"),
      });
      polling.catch((/** @type {unknown} */ error) => {
        const detail =
          errorCode(error) === 409 ? "another process is polling this bot token" : String(/** @type {Error} */ (error));
        state.setStatus("error", detail);
      });
    },

    async stop() {
      const current = bot;
      bot = null;
      if (current?.isRunning?.()) await current.stop();
      state.setStatus("stopped");
    },

    async sendGroup({ text, mentions = [], replyTo = null }) {
      if (!bot) throw invalid("telegram channel is not running");
      if (!channel.group) throw invalid(`channel ${channel.id} has no group`);
      const tags = mentions.map(
        (mention) =>
          `<a href="tg://user?id=${encodeURIComponent(mention.platformId)}">${mention.name.replace(/[<>&"]/g, "")}</a>`,
      );
      const body = tags.length ? `${text}\n${tags.join(" ")}` : text;
      const extra = replyTo
        ? { reply_parameters: { message_id: decodeId(replyTo).messageId, allow_sending_without_reply: true } }
        : {};
      const messageId = await send(channel.group, body, extra);
      state.remember(messageId);
      return { messageId };
    },

    async sendDm({ to, text }) {
      if (!bot) throw invalid("telegram channel is not running");
      const messageId = await send(to, text);
      state.remember(messageId);
      return { messageId };
    },

    async react({ messageId, emoji }) {
      if (!bot) return false;
      const wanted = REACTION_MAP[/** @type {keyof typeof REACTION_MAP} */ (emoji)] ?? emoji;
      if (!ALLOWED_REACTIONS.has(wanted)) return false;
      const target = decodeId(messageId);
      try {
        await bot.api.setMessageReaction(target.chatId, target.messageId, [{ type: "emoji", emoji: wanted }]);
        return true;
      } catch (error) {
        log.debug({ err: error }, "telegram reaction failed");
        return false;
      }
    },

    async listGroups() {
      const chats = await kv.get("chats");
      return Object.entries(chats ?? {})
        .map(([id, chat]) => /** @type {GroupInfo} */ ({ id, name: String(chat.name), size: null }))
        .toSorted((a, b) => a.name.localeCompare(b.name));
    },

    async listMembers() {
      if (!bot || !channel.group) return [];
      const admins = await bot.api.getChatAdministrators(channel.group);
      return admins
        .filter((/** @type {ChatMember} */ member) => !member.user.is_bot)
        .map((/** @type {ChatMember} */ member) => ({
          platformId: String(member.user.id),
          displayName: displayName(member.user),
          admin: true,
        }));
    },
  };
}
