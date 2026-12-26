import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { forbidden, invalid, unavailable } from '#core/errors.mjs';

import {
  DISCORD_CONTENT_LIMIT,
  DISCORD_CANNOT_DM,
  SUBMISSION_TIMEOUT_MS,
} from '../constants.mjs';
import { runAfter, settle } from '../task-runners.mjs';
import { PlatformBase, sendDirectly } from './base.mjs';
import {
  describeDiscordUser,
  discordCode,
  listChannelMembers,
  listGuildChannels,
} from './discord-directory.mjs';
import { normalizeMessage, normalizeReaction } from './discord-events.mjs';

/** @import * as DiscordModule from 'discord.js' */

/**
 * @import {
 *   Client,
 *   Message,
 *   MessageReaction,
 *   PartialMessageReaction,
 *   PartialUser,
 *   REST,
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
 * Waits outside the SDK rate-limit queue so shutdown can interrupt retries.
 * @param {REST} rest - Client REST manager
 * @param {typeof DiscordModule.RateLimitError} RateLimitError - SDK rate-limit error
 * @param {AbortSignal} lifetime - Adapter shutdown
 * @returns {REST['request']} The request function
 */
const retryRateLimitedRequests = (rest, RateLimitError, lifetime) => {
  const request = rest.request.bind(rest);
  return async options => {
    const signal = options.signal
      ? AbortSignal.any([lifetime, options.signal])
      : lifetime;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await request(options);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof RateLimitError)) {
          throw error;
        }
        const wait = Math.max(error.retryAfter, error.timeToReset);
        await delay(wait, undefined, { signal, ref: false });
      }
    }
  };
};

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
class DiscordPlatform extends PlatformBase {
  platform = /** @type {const} */ ('discord');
  capabilities = { reactions: true, pairing: false, members: true };
  /** @type {ChannelConfig} */
  #channel;
  #token;
  /** @type {Logger} */
  #log;
  /** @type {typeof DiscordModule | null} */
  #library;
  /** @type {Client | null} */
  #client = null;
  #lifetime = new AbortController();
  /** @type {Promise<void>} The latest login, over or not */
  #login = Promise.resolve();
  /** @type {AsyncLocalStorage<NonNullable<DirectMessage['dispatch']>>} */
  #dispatch = new AsyncLocalStorage();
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

    this.#lifetime = new AbortController();
    const client = this.#createClient(this.#library, this.#lifetime.signal);

    this.#client = client;
    this.#login = settle(
      () => client.login(this.#token),
      error => {
        this.#fail(loginFailure(error));
        this.#client = null;
      }
    );
    await this.#login;
  }

  /**
   * Logs the Discord client out and drops it.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const client = this.#client;

    this.#client = null;
    this.#lifetime.abort(unavailable('Messaging delivery is interrupted'));
    // A client destroyed halfway through its login connects again.
    await this.#login;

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
  async sendDm({ to, text, dispatch }) {
    const client = this.#client;

    if (!client) {
      throw invalid('discord channel is not running');
    }

    try {
      const user = await client.users.fetch(to);
      const target = await user.createDM();
      /**
       * Submits the content to the resolved DM channel.
       * @returns {ReturnType<typeof target.send>} The sent message
       */
      const send = () =>
        target.send({ content: text, allowedMentions: { parse: [] } });
      const sent = await (dispatch
        ? this.#dispatch.run(dispatch, () => dispatch(send))
        : send());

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
   * discord.js may queue or retry a content request after the adapter starts it.
   * @param {typeof DiscordModule.DefaultRestOptions} defaults - REST defaults
   * @param {AbortSignal} lifetime - Adapter shutdown
   * @returns {typeof defaults.makeRequest} Authorization at each HTTP attempt
   */
  #guardRestRequest(defaults, lifetime) {
    return (url, init) => {
      const dispatch = this.#dispatch.getStore() ?? sendDirectly;
      return dispatch(() => {
        lifetime.throwIfAborted();
        const posting =
          init.method === 'POST' && new URL(url).pathname.endsWith('/messages');
        const deadline = posting
          ? AbortSignal.timeout(SUBMISSION_TIMEOUT_MS)
          : lifetime;
        const signal = init.signal
          ? AbortSignal.any([deadline, init.signal])
          : deadline;
        return defaults.makeRequest(url, { ...init, signal });
      });
    };
  }

  /**
   * Creates the client and wires its events.
   *
   * @param {typeof DiscordModule} library - discord.js
   * @param {AbortSignal} lifetime - Adapter shutdown
   * @returns {Client} The client, not logged in
   */
  #createClient(
    {
      Client,
      GatewayIntentBits: Intents,
      Partials,
      Events,
      DefaultRestOptions,
      RateLimitError,
    },
    lifetime
  ) {
    const client = new Client({
      rest: {
        makeRequest: this.#guardRestRequest(DefaultRestOptions, lifetime),
        rejectOnRateLimit: ['/'],
      },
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
    client.rest.request = retryRateLimitedRequests(
      client.rest,
      RateLimitError,
      lifetime
    );
    this.#listen(client, Events);
    return client;
  }

  /**
   * Routes gateway events through the adapter.
   * @param {Client} client - Discord client
   * @param {typeof DiscordModule.Events} Events - Gateway event names
   */
  #listen(client, Events) {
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
