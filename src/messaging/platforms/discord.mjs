import { forbidden, invalid, unavailable } from '#core/errors.mjs';

import { DISCORD_CONTENT_LIMIT, DISCORD_CANNOT_DM } from '../constants.mjs';
import { runAfter } from '../utils.mjs';
import { PlatformBase } from './base.mjs';
import {
  describeDiscordUser,
  discordCode,
  listChannelMembers,
  listGuildChannels,
} from './discord-directory.mjs';
import { normalizeMessage, normalizeReaction } from './discord-events.mjs';

/**
 * @import {
 *   Client,
 *   Message,
 *   MessageReaction,
 *   PartialMessageReaction,
 *   PartialUser,
 *   SendableChannels,
 *   User,
 * } from 'discord.js'
 */
/** @import { Logger } from 'pino' */
/**
 * @import {
 *   ChannelConfig,
 *   DirectMessage,
 *   GroupInfo,
 *   GroupMessage,
 *   MemberInfo,
 *   Platform,
 *   PlatformOptions,
 *   ReactionRequest,
 *   SentMessage,
 *   UserNames,
 * } from '../types.d.ts'
 */

const INTENT_HELP =
  'enable the Message Content intent for the bot in the Discord Developer Portal';
const INVALID_TOKEN = 'invalid bot token';
/**
 * Gateway close codes after which discord.js gives up for good (it emits
 * ShardDisconnect only for these).
 */
const CLOSE_DETAILS = new Map([
  [4004, INVALID_TOKEN],
  [4014, INTENT_HELP],
]);
const DISALLOWED_INTENTS = /disallowed intents/i;
const TOKEN_ERROR = /token/i;

/**
 * Why login failed, for people.
 *
 * @param {unknown} error - The login failure
 * @returns {string} The status detail
 */
const loginFailure = error => {
  const message = String(/** @type {Error} */ (error)?.message ?? error);

  if (DISALLOWED_INTENTS.test(message)) {
    return INTENT_HELP;
  }

  return TOKEN_ERROR.test(message) ? INVALID_TOKEN : message;
};

/**
 * Discord through discord.js over the gateway. The bot needs the Message
 * Content privileged intent; reactions on older messages work through partials.
 *
 * @implements {Platform}
 */
export class DiscordPlatform extends PlatformBase {
  platform = /** @type {const} */ ('discord');
  capabilities = { reactions: true, pairing: false, members: true };
  /** @type {ChannelConfig} */
  #channel;
  #token;
  /** @type {Logger} */
  #log;
  /** @type {typeof import('discord.js') | null} */
  #library;
  /** @type {Client | null} */
  #client = null;
  /** @type {Promise<void>} */
  #inbound = Promise.resolve();

  /**
   * Creates a stopped adapter.
   *
   * @param {PlatformOptions} options - Channel, secrets, logger and an optional
   * discord.js override
   */
  constructor({ channel, secrets, log, lib }) {
    super();
    this.#channel = channel;
    this.#token = secrets.botToken ?? '';
    this.#log = log;
    this.#library = lib ?? null;
  }

  /**
   * Logs in to the gateway.
   *
   * @returns {Promise<void>}
   */
  async start() {
    if (!this.#library) {
      this.#library = await import('discord.js');
    }

    this.setStatus('connecting');

    const client = this.#createClient(this.#library);

    this.#client = client;

    try {
      await client.login(this.#token);
    } catch (error) {
      this.#fail(loginFailure(error));
      this.#client = null;
    }
  }

  /**
   * Logs the Discord client out and drops it.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const client = this.#client;

    this.#client = null;

    if (client) {
      await client.destroy();
    }

    this.setStatus('stopped');
  }

  /**
   * Posts in the group, tagging mentioned people; text over Discord's limit is
   * cut.
   *
   * @param {GroupMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendGroup({ text, mentions = [], replyTo = null }) {
    if (!this.#client) {
      throw invalid('discord channel is not running');
    }

    const { group } = this.#channel;

    if (!group) {
      throw invalid(`channel ${this.#channel.id} has no group`);
    }

    const target = await this.#textChannel(group);
    const tags = mentions.map(mention => `<@${mention.platformId}>`).join(' ');
    const room = DISCORD_CONTENT_LIMIT - (tags ? tags.length + 1 : 0);
    const body =
      text.length > room ? `${text.slice(0, Math.max(0, room - 1))}…` : text;
    const sent = await target.send({
      content: tags ? `${body}\n${tags}` : body,
      allowedMentions: {
        parse: [],
        users: mentions.map(mention => mention.platformId),
      },
      ...(replyTo
        ? { reply: { messageReference: replyTo, failIfNotExists: false } }
        : {}),
    });

    this.remember(sent.id);

    return { messageId: sent.id };
  }

  /**
   * Messages a person privately.
   *
   * @param {DirectMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendDm({ to, text }) {
    const client = this.#client;

    if (!client) {
      throw invalid('discord channel is not running');
    }

    try {
      const user = await client.users.fetch(to);
      const sent = await user.send({
        content: text,
        allowedMentions: { parse: [] },
      });

      this.remember(sent.id);

      return { messageId: sent.id };
    } catch (error) {
      if (discordCode(error) === DISCORD_CANNOT_DM) {
        throw forbidden('Discord refused the private message', error);
      }

      throw error;
    }
  }

  /**
   * Reacts to a message.
   *
   * @param {ReactionRequest} reaction - The reaction
   * @returns {Promise<boolean>} True when it was set
   */
  async react({ chatId, messageId, emoji }) {
    if (!this.#client) {
      return false;
    }

    try {
      const target = await this.#textChannel(chatId);
      const message = await target.messages.fetch(messageId);

      await message.react(emoji);

      return true;
    } catch (error) {
      this.#log.debug({ err: error }, 'discord reaction failed');

      return false;
    }
  }

  /**
   * The text channels of every server the bot is in.
   *
   * @returns {Promise<GroupInfo[]>} The channels
   */
  async listGroups() {
    if (!this.#client || !this.#library) {
      return [];
    }

    return listGuildChannels(this.#client, this.#library);
  }

  /**
   * The people who can see the group channel.
   *
   * @returns {Promise<MemberInfo[]>} The members
   */
  async listMembers() {
    const { group } = this.#channel;

    if (!this.#client || !this.#library || !group) {
      return [];
    }

    const target = await this.#textChannel(group);

    if (target.isDMBased()) {
      throw invalid(`Discord channel ${group} is not a server channel`);
    }

    return listChannelMembers(target, this.#library);
  }

  /**
   * What Discord calls a user.
   *
   * @param {string} platformId - The user id
   * @returns {Promise<UserNames | null>} The names, or null when not connected
   */
  async describeUser(platformId) {
    return this.#client ? describeDiscordUser(this.#client, platformId) : null;
  }

  /**
   * Records a failed login or a gateway that gave up. A refused token gets a
   * reason, since only a new one helps, which the dashboard offers first.
   *
   * @param {string} detail - Why, for people
   * @returns {void}
   */
  #fail(detail) {
    this.setStatus(
      'error',
      detail,
      detail === INVALID_TOKEN ? 'credentials' : null
    );
  }

  /**
   * Creates the client and wires its events.
   *
   * @param {typeof import('discord.js')} library - discord.js
   * @returns {Client} The client, not logged in
   */
  #createClient({ Client, GatewayIntentBits: Intents, Partials, Events }) {
    const client = new Client({
      intents: [
        Intents.Guilds,
        Intents.GuildMessages,
        Intents.MessageContent,
        Intents.GuildMessageReactions,
        Intents.DirectMessages,
        Intents.DirectMessageReactions,
      ],
      partials: [
        Partials.Channel,
        Partials.Message,
        Partials.Reaction,
        Partials.User,
      ],
      allowedMentions: { parse: [] },
    });

    client.on(Events.ClientReady, ready => {
      this.setAccount(ready.user?.tag ?? null);
      this.setStatus('connected');
    });
    client.on(
      Events.ShardDisconnect,
      (/** @type {{ code?: number }} */ event) => {
        const code = Number(event?.code ?? 0);

        this.#fail(
          CLOSE_DETAILS.get(code) ??
            `disconnected by Discord (close code ${code})`
        );
      }
    );
    client.on(Events.ShardReconnecting, () =>
      this.setStatus('connecting', 'reconnecting')
    );
    client.on(Events.ShardResume, () => this.setStatus('connected'));
    client.on(Events.Error, (/** @type {unknown} */ error) =>
      this.#log.warn({ err: error }, 'discord client error')
    );
    client.on(Events.MessageCreate, message =>
      this.#inOrder(() => this.#onMessage(message), 'discord message failed')
    );
    client.on(Events.MessageReactionAdd, (reaction, user) =>
      this.#inOrder(
        () => this.#onReaction(reaction, user),
        'discord reaction failed'
      )
    );

    return client;
  }

  /**
   * Handles events one at a time, so a message that needs a fetch (its quoted
   * reference) is not overtaken.
   *
   * @param {() => Promise<void>} task - The handler
   * @param {string} failure - Logged when it fails
   * @returns {void}
   */
  #inOrder(task, failure) {
    this.#inbound = runAfter(this.#inbound, task, error =>
      this.#log.warn({ err: error }, failure)
    );
  }

  /**
   * Emits a person's message in the group or a private chat.
   *
   * @param {Message} message - The message
   * @returns {Promise<void>}
   */
  async #onMessage(message) {
    const botId = this.#client?.user?.id;

    if (!botId || message.author?.bot || message.system) {
      return;
    }

    if (
      message.guildId
        ? message.channelId !== this.#channel.group
        : !this.#library ||
          message.channel?.type !== this.#library.ChannelType.DM
    ) {
      return;
    }

    const voice = Boolean(
      this.#library &&
      message.flags?.has?.(this.#library.MessageFlags.IsVoiceMessage)
    );
    const payload = await normalizeMessage(message, {
      botId,
      voice,
      /**
       * Whether the bot sent a message.
       *
       * @param {string} id - Message id
       * @returns {boolean} True for a recent bot message
       */
      isSent: id => this.isSent(id),
      log: this.#log,
    });

    this.emit('message', payload);
  }

  /**
   * Emits a person's reaction in the group or a private chat.
   *
   * @param {MessageReaction | PartialMessageReaction} reaction - The reaction
   * @param {User | PartialUser} user - Who reacted
   * @returns {Promise<void>}
   */
  async #onReaction(reaction, user) {
    const botId = this.#client?.user?.id;

    if (!botId || user?.bot || user?.id === botId) {
      return;
    }

    const payload = await normalizeReaction(
      reaction,
      user,
      this.#channel.group
    );

    if (payload) {
      this.emit('reaction', payload);
    }
  }

  /**
   * A channel the bot can post in.
   *
   * @param {string} id - Channel id
   * @returns {Promise<SendableChannels>} The channel
   */
  async #textChannel(id) {
    if (!this.#client) {
      throw unavailable('discord channel is not running');
    }

    const target = await this.#client.channels.fetch(id);

    if (!target?.isSendable()) {
      throw invalid(
        `Discord channel ${id} is not a text channel the bot can post in`
      );
    }

    return target;
  }
}

/**
 * Creates a Discord adapter.
 *
 * @param {PlatformOptions} options - Channel, secrets, logger and an optional
 * discord.js override
 * @returns {DiscordPlatform} The adapter, stopped
 */
export const createPlatform = options => new DiscordPlatform(options);
