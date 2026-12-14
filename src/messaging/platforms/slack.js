import { forbidden, invalid, unavailable } from "../../core/errors.js";
import { createPlatformState } from "./base.js";
import { fetchLimited } from "./download.js";

/** @import { App } from '@slack/bolt' */
/** @import { ReactionAddedEvent } from '@slack/types' */
/** @import { Platform, PlatformOptions, PlatformAttachment, PlatformMessage, GroupInfo } from '../model.js' */

/**
 * @typedef {{ mimetype?: string, subtype?: string, size?: number, name?: string, url_private?: string,
 *   url_private_download?: string }} SlackFile
 */

/**
 * The fields read from a message event. Bolt types each subtype as its own shape, and this adapter filters subtypes
 * at run time, so one flat shape fits better than narrowing the union.
 * @typedef {{ subtype?: string, bot_id?: string, user?: string, channel: string, channel_type?: string,
 *   text?: string, ts: string, thread_ts?: string, parent_user_id?: string, files?: SlackFile[] }} SlackMessage
 */

/** Slack reacts by emoji name, not by character. */
const REACTION_NAMES = Object.freeze({
  "\u{1F44D}": "+1",
  "\u{1F44E}": "-1",
  "\u{1F4E8}": "incoming_envelope",
  "\u{1F440}": "eyes",
  "✅": "white_check_mark",
});
const REACTION_EMOJI = Object.freeze({
  "+1": "\u{1F44D}",
  thumbsup: "\u{1F44D}",
  "-1": "\u{1F44E}",
  thumbsdown: "\u{1F44E}",
});
/** Message subtypes that are a person writing; edits, joins, bot posts and the like are ignored. */
const PERSON_SUBTYPES = new Set([undefined, "file_share", "thread_broadcast"]);
const PAGE_LIMIT = 10;
/** users.info calls in flight at once while listing members (Bolt's client retries 429s by itself). */
const LOOKUPS_AT_ONCE = 8;
/** Threads the bot has answered in, kept across restarts so follow-ups there still reach it. */
const THREADS_KEY = "threads";
const THREADS_KEPT = 500;

/**
 * @param {string} chatId
 * @param {string} ts
 */
const encodeId = (chatId, ts) => `${chatId}:${ts}`;

/** @param {string} id */
function decodeId(id) {
  const at = id.indexOf(":");
  return { chatId: id.slice(0, at), ts: id.slice(at + 1) };
}

/** @param {unknown} error */
const slackError = (error) => String(/** @type {{ data?: { error?: unknown } }} */ (error)?.data?.error ?? "");

/** @param {unknown[]} parts */
const joinParts = (parts) => parts.map(String).join(" ");

/**
 * Bolt's logger interface on top of pino.
 * @param {import('pino').Logger} log
 */
function boltLogger(log) {
  let level = "info";
  return {
    debug: (/** @type {unknown[]} */ ...parts) => log.debug(joinParts(parts)),
    info: (/** @type {unknown[]} */ ...parts) => log.debug(joinParts(parts)),
    warn: (/** @type {unknown[]} */ ...parts) => log.warn(joinParts(parts)),
    error: (/** @type {unknown[]} */ ...parts) => log.error(joinParts(parts)),
    /** @param {string} value */
    setLevel(value) {
      level = value;
    },
    getLevel: () => level,
    setName() {},
  };
}

/**
 * Slack through Bolt in Socket Mode (no public URL): a bot token (xoxb-) and an app-level token (xapp-) with
 * `connections:write`.
 * @param {PlatformOptions} options
 * @returns {Platform}
 */
export function createPlatform({ channel, secrets, kv, log, lib }) {
  const state = createPlatformState();
  const botToken = secrets.botToken ?? "";
  /** @type {App | null} */
  let app = null;
  /** @type {string | null} */
  let botUserId = null;
  /** @type {string[]} */
  let threads = [];

  /** @param {string} root  encoded id of a thread's first message */
  const rememberThread = async (root) => {
    if (threads.includes(root)) return;
    threads = [...threads, root].slice(-THREADS_KEPT);
    try {
      await kv.set(THREADS_KEY, threads);
    } catch (error) {
      log.warn({ err: error }, "slack thread not remembered across restarts");
    }
  };

  /** @param {SlackFile} file */
  const attachmentOf = (file) => {
    const mime = String(file.mimetype ?? "");
    /** @type {PlatformAttachment['kind']} */
    let kind = "file";
    if (file.subtype === "slack_audio") kind = "voice";
    else if (mime.startsWith("image/")) kind = "image";
    else if (mime.startsWith("audio/")) kind = "audio";
    else if (mime.startsWith("video/")) kind = "video";
    return /** @type {PlatformAttachment} */ ({
      kind,
      mime: mime || null,
      size: typeof file.size === "number" ? file.size : null,
      name: file.name ?? null,
      download: (maxBytes) =>
        fetchLimited(file.url_private_download ?? file.url_private ?? "", {
          maxBytes,
          headers: { authorization: `Bearer ${botToken}` },
        }),
    });
  };

  /** @param {SlackMessage} event */
  const onMessage = (event) => {
    if (!PERSON_SUBTYPES.has(event.subtype) || event.bot_id || !event.user || event.user === botUserId) return;
    const isDm = event.channel_type === "im";
    if (!isDm && event.channel !== channel.group) return;
    const raw = String(event.text ?? "");
    const mentionsBot = Boolean(botUserId && raw.includes(`<@${botUserId}>`));
    const text = botUserId ? raw.replace(new RegExp(`^\\s*<@${botUserId}>[\\s,:]*`), "") : raw;
    const threadParent = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : null;
    const root = threadParent ? encodeId(event.channel, threadParent) : null;
    /** @type {PlatformMessage} */
    const payload = {
      chatKind: isDm ? "dm" : "group",
      chatId: event.channel,
      messageId: encodeId(event.channel, event.ts),
      sender: { platformId: event.user, displayName: null },
      text,
      attachments: (event.files ?? []).map(attachmentOf),
      quoted: root
        ? {
            messageId: root,
            text: "",
            // The bot answers a group message in a thread under it, so the root is usually the person's own message.
            fromBot:
              Boolean(botUserId && event.parent_user_id === botUserId) || state.isSent(root) || threads.includes(root),
          }
        : null,
      mentionsBot,
      at: Math.round(Number(event.ts) * 1000) || Date.now(),
    };
    state.emit("message", payload);
  };

  /** @param {ReactionAddedEvent} event */
  const onReaction = (event) => {
    if (!event.user || event.user === botUserId || event.item?.type !== "message") return;
    const emoji = REACTION_EMOJI[/** @type {keyof typeof REACTION_EMOJI} */ (String(event.reaction).split("::")[0])];
    if (!emoji) return;
    const chatId = String(event.item.channel);
    const isDm = chatId.startsWith("D");
    if (!isDm && chatId !== channel.group) return;
    state.emit("reaction", {
      chatKind: isDm ? "dm" : "group",
      chatId,
      messageId: encodeId(chatId, event.item.ts),
      sender: { platformId: event.user, displayName: null },
      emoji,
      at: Date.now(),
    });
  };

  /**
   * @param {string} chatId
   * @param {string} text
   * @param {string | null} threadTs
   */
  const post = async (chatId, text, threadTs) => {
    if (!app) throw unavailable("slack channel is not running");
    const response = await app.client.apiCall("chat.postMessage", {
      channel: chatId,
      text,
      mrkdwn: true,
      unfurl_links: false,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    const result = /** @type {{ channel?: string, ts?: string }} */ (response);
    const messageId = encodeId(String(result.channel ?? chatId), String(result.ts));
    state.remember(messageId);
    if (threadTs) await rememberThread(encodeId(String(result.channel ?? chatId), threadTs));
    return { messageId };
  };

  return {
    platform: "slack",
    capabilities: { reactions: true, pairing: false, members: true },
    on: state.on,
    status: state.status,

    async start() {
      let library = lib;
      if (!library) library = await import("@slack/bolt");
      state.setStatus("connecting");
      const stored = await kv.get(THREADS_KEY);
      threads = Array.isArray(stored) ? stored.filter((item) => typeof item === "string") : [];
      const logger = boltLogger(log);
      const receiver = new library.SocketModeReceiver({ appToken: secrets.appToken ?? "", logger });
      receiver.client.on("reconnecting", () => {
        if (app && botUserId) state.setStatus("connecting", "reconnecting to Slack");
      });
      receiver.client.on("connected", () => {
        if (app && botUserId) state.setStatus("connected");
      });
      /** @type {App} */
      const created = new library.App({ token: botToken, receiver, logger });
      app = created;
      created.event("message", async ({ event }) => {
        onMessage(/** @type {SlackMessage} */ (event));
      });
      created.event("reaction_added", async ({ event }) => {
        onReaction(event);
      });
      created.error(async (/** @type {unknown} */ error) => {
        log.warn({ err: error }, "slack handler failed");
      });
      try {
        await created.start();
        const auth = await created.client.auth.test();
        botUserId = auth.user_id ?? null;
        state.setAccount(auth.team ? `${auth.user}@${auth.team}` : (auth.user ?? null));
        state.setStatus("connected");
      } catch (error) {
        const code = slackError(error);
        state.setStatus("error", code === "invalid_auth" ? "invalid bot or app token" : code || String(error));
        app = null;
      }
    },

    async stop() {
      const current = app;
      app = null;
      if (current) await current.stop();
      state.setStatus("stopped");
    },

    async sendGroup({ text, mentions = [], replyTo = null }) {
      if (!app) throw invalid("slack channel is not running");
      if (!channel.group) throw invalid(`channel ${channel.id} has no group`);
      const tags = mentions.map((mention) => `<@${mention.platformId}>`);
      const body = tags.length ? `${text}\n${tags.join(" ")}` : text;
      return post(channel.group, body, replyTo ? decodeId(replyTo).ts : null);
    },

    async sendDm({ to, text }) {
      if (!app) throw invalid("slack channel is not running");
      try {
        const opened = await app.client.conversations.open({ users: to });
        return await post(String(opened.channel?.id), text, null);
      } catch (error) {
        if (["user_not_found", "cannot_dm_bot", "user_disabled"].includes(slackError(error))) {
          throw forbidden("Slack refused the private message");
        }
        throw error;
      }
    },

    async react({ messageId, emoji }) {
      const name = REACTION_NAMES[/** @type {keyof typeof REACTION_NAMES} */ (emoji)];
      if (!app || !name) return false;
      const target = decodeId(messageId);
      try {
        await app.client.reactions.add({ channel: target.chatId, timestamp: target.ts, name });
        return true;
      } catch (error) {
        log.debug({ err: error }, "slack reaction failed");
        return false;
      }
    },

    async listGroups() {
      if (!app) return [];
      /** @type {GroupInfo[]} */
      const out = [];
      /** @type {string | undefined} */
      let cursor;
      for (let page = 0; page < PAGE_LIMIT; page++) {
        const result = await app.client.conversations.list({
          types: "public_channel,private_channel",
          exclude_archived: true,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        for (const item of result.channels ?? []) {
          if (item.id) out.push({ id: item.id, name: `#${item.name}`, size: item.num_members ?? null });
        }
        cursor = result.response_metadata?.next_cursor;
        if (!cursor) break;
      }
      return out.toSorted((a, b) => a.name.localeCompare(b.name));
    },

    async listMembers() {
      const current = app;
      if (!current || !channel.group) return [];
      /** @type {string[]} */
      const ids = [];
      /** @type {string | undefined} */
      let cursor;
      for (let page = 0; page < PAGE_LIMIT; page++) {
        const result = await current.client.conversations.members({
          channel: channel.group,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        ids.push(...(result.members ?? []).filter((/** @type {string} */ id) => id !== botUserId));
        cursor = result.response_metadata?.next_cursor;
        if (!cursor) break;
      }
      /** @type {import('../model.js').MemberInfo[]} */
      const out = [];
      for (let start = 0; start < ids.length; start += LOOKUPS_AT_ONCE) {
        const infos = await Promise.all(
          ids.slice(start, start + LOOKUPS_AT_ONCE).map((id) => current.client.users.info({ user: id })),
        );
        for (const [index, info] of infos.entries()) {
          if (info.user?.is_bot) continue;
          out.push({
            platformId: /** @type {string} */ (ids[start + index]),
            displayName: info.user?.profile?.display_name || info.user?.real_name || info.user?.name || null,
            admin: Boolean(info.user?.is_admin),
          });
        }
      }
      return out;
    },
  };
}
