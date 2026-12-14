import { forbidden, invalid, unavailable } from "../../core/errors.js";
import { createPlatformState } from "./base.js";
import { fetchLimited } from "./download.js";

/** @import { Client, GuildMember, Message, MessageReaction, PartialMessageReaction, PartialUser, User } from 'discord.js' */
/** @import { Platform, PlatformOptions, PlatformAttachment, PlatformMessage, GroupInfo } from '../model.js' */

const DISCORD_CANNOT_DM = 50007;
const DISCORD_MISSING_ACCESS = 50001;
const CONTENT_LIMIT = 2000;
const MEMBER_PAGE = 1000;
const MEMBER_PAGES = 10;
const INTENT_HELP = "enable the Message Content intent for the bot in the Discord Developer Portal";
/** Gateway close codes after which discord.js gives up for good (it emits ShardDisconnect only for these). */
const CLOSE_DETAILS = Object.freeze({ 4004: "invalid bot token", 4014: INTENT_HELP });

/** @param {unknown} error */
const discordCode = (error) => Number(/** @type {{ code?: unknown }} */ (error)?.code ?? 0);

/** @param {string} contentType */
const kindOf = (contentType) => {
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("audio/")) return "audio";
  if (contentType.startsWith("video/")) return "video";
  return "file";
};

/**
 * Discord through discord.js over the gateway. The bot needs the Message Content privileged intent; reactions on
 * older messages work through partials.
 * @param {PlatformOptions} options
 * @returns {Platform}
 */
export function createPlatform({ channel, secrets, log, lib }) {
  const state = createPlatformState();
  /** @type {typeof import('discord.js') | null} */
  let library = lib ?? null;
  /** @type {Client | null} */
  let client = null;

  /** @param {Message} message */
  const attachmentsOf = (message) => {
    const voice = Boolean(library && message.flags?.has?.(library.MessageFlags.IsVoiceMessage));
    /** @type {PlatformAttachment[]} */
    const out = [];
    for (const item of message.attachments?.values?.() ?? []) {
      const contentType = String(item.contentType ?? "");
      out.push({
        kind: voice && contentType.startsWith("audio/") ? "voice" : kindOf(contentType),
        mime: contentType || null,
        size: typeof item.size === "number" ? item.size : null,
        name: item.name ?? null,
        download: (maxBytes) => fetchLimited(item.url, { maxBytes }),
      });
    }
    return out;
  };

  /** @param {Message} message */
  const onMessage = async (message) => {
    if (!client?.user || message.author?.bot || message.system) return;
    const isDm = !message.guildId;
    if (!isDm && message.channelId !== channel.group) return;
    const botId = client.user.id;
    const mentionsBot = Boolean(message.mentions?.users?.has?.(botId));
    const text = String(message.content ?? "").replace(new RegExp(`^\\s*<@!?${botId}>[\\s,:]*`), "");
    /** @type {PlatformMessage['quoted']} */
    let quoted = null;
    if (message.reference?.messageId) {
      quoted = { messageId: message.reference.messageId, text: "", fromBot: state.isSent(message.reference.messageId) };
      try {
        const referenced = await message.fetchReference();
        quoted = {
          messageId: referenced.id,
          text: String(referenced.content ?? ""),
          fromBot: referenced.author?.id === botId,
        };
      } catch (error) {
        log.debug({ err: error }, "discord reference not available");
      }
    }
    /** @type {PlatformMessage} */
    const payload = {
      chatKind: isDm ? "dm" : "group",
      chatId: message.channelId,
      messageId: message.id,
      sender: {
        platformId: message.author.id,
        displayName: message.member?.displayName ?? message.author.globalName ?? message.author.username ?? null,
      },
      text,
      attachments: attachmentsOf(message),
      quoted,
      mentionsBot,
      at: Number(message.createdTimestamp ?? Date.now()),
    };
    state.emit("message", payload);
  };

  /**
   * @param {MessageReaction | PartialMessageReaction} reaction
   * @param {User | PartialUser} user
   */
  const onReaction = async (reaction, user) => {
    if (!client?.user || user?.bot || user?.id === client.user.id) return;
    let full = reaction;
    if (reaction.partial) full = await reaction.fetch();
    const message = full.message;
    const isDm = !message.guildId;
    if (!isDm && message.channelId !== channel.group) return;
    const emoji = full.emoji?.name;
    if (!emoji) return;
    state.emit("reaction", {
      chatKind: isDm ? "dm" : "group",
      chatId: message.channelId,
      messageId: message.id,
      sender: { platformId: user.id, displayName: user.globalName ?? user.username ?? null },
      emoji,
      at: Date.now(),
    });
  };

  let inbound = Promise.resolve();
  /**
   * Events are handled one at a time, so a message that needs a fetch (its quoted reference) is not overtaken.
   * @param {() => Promise<void>} fn
   * @param {string} failure
   */
  const inOrder = (fn, failure) => {
    inbound = inbound.then(fn).catch((error) => log.warn({ err: error }, failure));
  };

  /** @param {string} id */
  const textChannel = async (id) => {
    if (!client) throw unavailable("discord channel is not running");
    const target = await client.channels.fetch(id);
    if (!target?.isSendable()) {
      throw invalid(`Discord channel ${id} is not a text channel the bot can post in`);
    }
    return target;
  };

  return {
    platform: "discord",
    capabilities: { reactions: true, pairing: false, members: true },
    on: state.on,
    status: state.status,

    async start() {
      if (!library) library = await import("discord.js");
      const { Client, GatewayIntentBits: Intents, Partials, Events } = library;
      state.setStatus("connecting");
      client = new Client({
        intents: [
          Intents.Guilds,
          Intents.GuildMessages,
          Intents.MessageContent,
          Intents.GuildMessageReactions,
          Intents.DirectMessages,
          Intents.DirectMessageReactions,
        ],
        partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
        allowedMentions: { parse: [] },
      });
      client.on(Events.ClientReady, (ready) => {
        state.setAccount(ready.user?.tag ?? null);
        state.setStatus("connected");
      });
      client.on(Events.ShardDisconnect, (/** @type {{ code?: number }} */ event) => {
        const code = Number(event?.code ?? 0);
        state.setStatus(
          "error",
          CLOSE_DETAILS[/** @type {keyof typeof CLOSE_DETAILS} */ (code)] ??
            `disconnected by Discord (close code ${code})`,
        );
      });
      client.on(Events.ShardReconnecting, () => state.setStatus("connecting", "reconnecting"));
      client.on(Events.ShardResume, () => state.setStatus("connected"));
      client.on(Events.Error, (/** @type {unknown} */ error) => log.warn({ err: error }, "discord client error"));
      client.on(Events.MessageCreate, (message) => {
        inOrder(() => onMessage(message), "discord message failed");
      });
      client.on(Events.MessageReactionAdd, (reaction, user) => {
        inOrder(() => onReaction(reaction, user), "discord reaction failed");
      });
      try {
        await client.login(secrets.botToken ?? "");
      } catch (error) {
        const message = String(/** @type {Error} */ (error)?.message ?? error);
        const detail = /disallowed intents/i.test(message)
          ? INTENT_HELP
          : /token/i.test(message)
            ? "invalid bot token"
            : message;
        state.setStatus("error", detail);
        client = null;
      }
    },

    async stop() {
      const current = client;
      client = null;
      if (current) await current.destroy();
      state.setStatus("stopped");
    },

    async sendGroup({ text, mentions = [], replyTo = null }) {
      if (!client) throw invalid("discord channel is not running");
      if (!channel.group) throw invalid(`channel ${channel.id} has no group`);
      const target = await textChannel(channel.group);
      const tags = mentions.map((mention) => `<@${mention.platformId}>`).join(" ");
      const room = CONTENT_LIMIT - (tags ? tags.length + 1 : 0);
      const body = text.length > room ? `${text.slice(0, Math.max(0, room - 1))}…` : text;
      const sent = await target.send({
        content: tags ? `${body}\n${tags}` : body,
        allowedMentions: { parse: [], users: mentions.map((mention) => mention.platformId) },
        ...(replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
      });
      state.remember(sent.id);
      return { messageId: sent.id };
    },

    async sendDm({ to, text }) {
      if (!client) throw invalid("discord channel is not running");
      try {
        const user = await client.users.fetch(to);
        const sent = await user.send({ content: text, allowedMentions: { parse: [] } });
        state.remember(sent.id);
        return { messageId: sent.id };
      } catch (error) {
        if (discordCode(error) === DISCORD_CANNOT_DM) throw forbidden("Discord refused the private message");
        throw error;
      }
    },

    async react({ chatId, messageId, emoji }) {
      if (!client) return false;
      try {
        const target = await textChannel(chatId);
        const message = await target.messages.fetch(messageId);
        await message.react(emoji);
        return true;
      } catch (error) {
        log.debug({ err: error }, "discord reaction failed");
        return false;
      }
    },

    async listGroups() {
      if (!client || !library) return [];
      const { ChannelType } = library;
      /** @type {GroupInfo[]} */
      const out = [];
      for (const guild of client.guilds.cache.values()) {
        for (const item of guild.channels.cache.values()) {
          if (item.type !== ChannelType.GuildText && item.type !== ChannelType.GuildAnnouncement) continue;
          out.push({ id: item.id, name: `${guild.name} #${item.name}`, size: guild.memberCount ?? null });
        }
      }
      return out.toSorted((a, b) => a.name.localeCompare(b.name));
    },

    /**
     * Listed over REST, not from the cache (which holds only members seen since boot). Discord serves the list only
     * with the Server Members intent turned on in the Developer Portal; the gateway does not need it.
     */
    async listMembers() {
      if (!client || !library || !channel.group) return [];
      const target = await textChannel(channel.group);
      if (target.isDMBased()) throw invalid(`Discord channel ${channel.group} is not a server channel`);
      const { PermissionFlagsBits } = library;
      /** @type {GuildMember[]} */
      const everyone = [];
      /** @type {string | undefined} */
      let after;
      for (let page = 0; page < MEMBER_PAGES; page++) {
        let batch;
        try {
          batch = await target.guild.members.list({ limit: MEMBER_PAGE, ...(after ? { after } : {}) });
        } catch (error) {
          if (discordCode(error) === DISCORD_MISSING_ACCESS) {
            throw invalid("turn on the Server Members intent for the bot in the Discord Developer Portal");
          }
          throw error;
        }
        everyone.push(...batch.values());
        if (batch.size < MEMBER_PAGE) break;
        after = batch.lastKey();
      }
      return everyone
        .filter((member) => !member.user?.bot && target.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel))
        .map((member) => ({
          platformId: member.id,
          displayName: member.displayName ?? null,
          admin: Boolean(member.permissions?.has?.(PermissionFlagsBits.Administrator)),
        }));
    },
  };
}
