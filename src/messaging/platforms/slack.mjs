import { trimOldest } from '#core/collections.mjs';
import { forbidden, invalid, unavailable } from '#core/errors.mjs';

import { SLACK_THREADS_KEPT } from '../constants.mjs';
import { PlatformBase } from './base.mjs';
import {
  createSlackCall,
  DISPATCH_INTERRUPTED,
  DISPATCH_REFUSED,
} from './slack-api.mjs';
import {
  BoltLogger,
  describeSlackUser,
  listChannelMembers,
  listChannels,
} from './slack-directory.mjs';
import {
  decodeId,
  encodeId,
  isPersonMessage,
  normalizeMessage,
  normalizeReaction,
  slackError,
} from './slack-events.mjs';

/** @import { WebClient } from '@slack/web-api' */
/** @import { App } from '@slack/bolt' */
/** @import { ReactionAddedEvent } from '@slack/types' */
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
 *   ScopedKv,
 *   SentMessage,
 *   UserNames,
 * } from '../types.d.ts'
 */
/** @import { BotContext, SlackMessage } from './slack-events.mjs' */

/** Slack reacts by emoji name, not by character. */
const REACTION_NAMES = new Map([
  ['👍', '+1'],
  ['👎', '-1'],
  ['📨', 'incoming_envelope'],
  ['👀', 'eyes'],
  ['✅', 'white_check_mark'],
]);
const DM_REFUSALS = new Set([
  'user_not_found',
  'cannot_dm_bot',
  'user_disabled',
  DISPATCH_REFUSED,
]);
/**
 * Threads the bot has answered in, kept across restarts so follow-ups there
 * still reach it.
 */
const THREADS_KEY = 'threads';

/**
 * Slack through Bolt in Socket Mode (no public URL): a bot token (xoxb-) and an
 * app-level token (xapp-) with `connections:write`.
 *
 * @implements {Platform}
 */
class SlackPlatform extends PlatformBase {
  platform = /** @type {const} */ ('slack');
  capabilities = { reactions: true, pairing: false, members: true };
  /** @type {ChannelConfig} */
  #channel;
  /** @type {Record<string, string>} */
  #secrets;
  /** @type {ScopedKv} */
  #kv;
  /** @type {Logger} */
  #log;
  /** @type {any} */
  #lib;
  /** @type {App | null} */
  #app = null;
  #lifetime = new AbortController();
  /** @type {ReturnType<typeof createSlackCall> | null} */
  #call = null;
  /** @type {string | null} */
  #botUserId = null;
  /** @type {Set<string>} Insertion-ordered, so the oldest thread is dropped first */
  #threads = new Set();

  /**
   * Creates a stopped adapter.
   *
   * @param {PlatformOptions} options - Channel, secrets, kv, logger and an
   * optional Bolt override
   */
  constructor({ channel, secrets, kv, log, lib }) {
    super();
    this.#channel = channel;
    this.#secrets = secrets;
    this.#kv = kv;
    this.#log = log;
    this.#lib = lib;
  }

  /**
   * Opens the Socket Mode connection and learns the bot's identity.
   *
   * @returns {Promise<void>}
   */
  async start() {
    let library = this.#lib;

    if (!library) {
      library = await import('@slack/bolt');
    }

    this.setStatus('connecting');
    await this.#loadThreads();

    const app = this.#createApp(library);

    this.#lifetime = new AbortController();
    this.#call = createSlackCall(
      app.webClientOptions,
      this.#secrets.botToken,
      this.#lifetime.signal
    );
    this.#app = app;

    try {
      // Both check the bot token, before the socket opens.
      await app.init();
      const auth = await app.client.auth.test();

      // Stopped meanwhile: starting now would open a socket nobody closes.
      if (this.#app !== app) {
        return;
      }

      this.#botUserId = auth.user_id ?? null;
      this.setAccount(
        auth.team ? `${auth.user}@${auth.team}` : (auth.user ?? null)
      );
      await app.start();
      this.setStatus('connected');
    } catch (error) {
      const code = slackError(error);
      const refused = code === 'invalid_auth';

      this.setStatus(
        'error',
        refused ? 'invalid bot or app token' : code || String(error),
        refused ? 'credentials' : null
      );
      this.#app = null;
      this.#call = null;
    }
  }

  /**
   * Stops the Slack app and drops it.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const app = this.#app;

    this.#app = null;
    this.#call = null;
    this.#lifetime.abort(unavailable('Messaging delivery is interrupted'));

    if (app) {
      await app.stop();
    }

    this.setStatus('stopped');
  }

  /**
   * Posts in the group, tagging mentioned people; a reply goes in the thread of
   * the message it answers.
   *
   * @param {GroupMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendGroup({ text, mentions = [], replyTo = null }) {
    if (!this.#call) {
      throw invalid('slack channel is not running');
    }

    const { group } = this.#channel;

    if (!group) {
      throw invalid(`channel ${this.#channel.id} has no group`);
    }

    const tags = mentions.map(mention => `<@${mention.platformId}>`);
    const body = tags.length ? `${text}\n${tags.join(' ')}` : text;
    return this.#post(
      this.#call,
      group,
      body,
      replyTo ? decodeId(replyTo).ts : null
    );
  }

  /**
   * Messages a person privately.
   *
   * @param {DirectMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendDm({ to, text, dispatch }) {
    if (!this.#app || !this.#call) {
      throw invalid('slack channel is not running');
    }

    const call = dispatch
      ? createSlackCall(
          this.#app.webClientOptions,
          this.#secrets.botToken,
          this.#lifetime.signal,
          dispatch
        )
      : this.#call;

    try {
      const opened = await call('conversations.open', { users: to });
      const { channel } = /** @type {{ channel?: { id?: string } }} */ (opened);
      if (!channel?.id?.startsWith('D')) {
        throw forbidden('Slack did not open a private conversation');
      }
      return await this.#post(call, channel.id, text, null);
    } catch (error) {
      const code = slackError(error);
      if (code === DISPATCH_INTERRUPTED) {
        throw unavailable('Messaging delivery is interrupted', error);
      }
      if (DM_REFUSALS.has(code)) {
        throw forbidden('Slack refused the private message', error);
      }

      throw error;
    }
  }

  /**
   * Reacts with one of the emoji the adapter knows Slack's name for.
   *
   * @param {ReactionRequest} reaction - The reaction
   * @returns {Promise<boolean>} True when it was set
   */
  async react({ messageId, emoji }) {
    const name = REACTION_NAMES.get(emoji);

    if (!this.#call || !name) {
      return false;
    }

    const target = decodeId(messageId);

    try {
      await this.#call('reactions.add', {
        channel: target.chatId,
        timestamp: target.ts,
        name,
      });

      return true;
    } catch (error) {
      this.#log.debug({ err: error }, 'slack reaction failed');

      return false;
    }
  }

  /**
   * The channels the bot can see.
   *
   * @returns {Promise<GroupInfo[]>} The channels
   */
  async listGroups() {
    if (!this.#app) {
      return [];
    }

    return listChannels(this.#app.client);
  }

  /**
   * The people in the group channel.
   *
   * @returns {Promise<MemberInfo[]>} The members
   */
  async listMembers() {
    const { group } = this.#channel;

    if (!this.#app || !group) {
      return [];
    }

    return listChannelMembers(this.#app.client, group, this.#botUserId);
  }

  /**
   * What Slack calls a user.
   *
   * @param {string} platformId - The user id
   * @returns {Promise<UserNames | null>} The names, or null when not connected
   */
  async describeUser(platformId) {
    return this.#app ? describeSlackUser(this.#app.client, platformId) : null;
  }

  /**
   * What message normalization needs to know about the bot.
   *
   * @returns {BotContext} The bot context
   */
  #context() {
    return {
      botUserId: this.#botUserId,
      botToken: this.#secrets.botToken ?? '',
      group: this.#channel.group,
      /**
       * Whether the bot posted or answered in a thread.
       *
       * @param {string} root - The thread root's id
       * @returns {boolean} True for one of the bot's threads
       */
      isBotThread: root => this.isSent(root) || this.#threads.has(root),
    };
  }

  /**
   * Creates the Bolt app and wires its events.
   *
   * @param {any} library - @slack/bolt
   * @returns {App} The app, not started
   */
  #createApp(library) {
    const logger = new BoltLogger(this.#log);
    const receiver = new library.SocketModeReceiver({
      appToken: this.#secrets.appToken ?? '',
      logger,
    });

    receiver.client.on('reconnecting', () => {
      if (this.#app && this.#botUserId) {
        this.setStatus('connecting', 'reconnecting to Slack');
      }
    });
    receiver.client.on('connected', () => {
      if (this.#app && this.#botUserId) {
        this.setStatus('connected');
      }
    });

    /** @type {App} */
    const app = new library.App({
      token: this.#secrets.botToken ?? '',
      receiver,
      logger,
      // Otherwise the constructor checks the token in a promise nobody
      // handles, and a refused one ends the daemon.
      deferInitialization: true,
    });

    app.event('message', async ({ event }) =>
      this.#onMessage(/** @type {SlackMessage} */ (event))
    );
    app.event('reaction_added', async ({ event }) => this.#onReaction(event));
    app.error(async (/** @type {unknown} */ error) => {
      this.#log.warn({ err: error }, 'slack handler failed');
    });

    return app;
  }

  /**
   * Emits a person's message in the group or a DM.
   *
   * @param {SlackMessage} event - The event
   * @returns {void}
   */
  #onMessage(event) {
    const context = this.#context();

    if (isPersonMessage(event, context)) {
      this.emit(
        'message',
        normalizeMessage(
          /** @type {SlackMessage & { user: string }} */ (event),
          context
        )
      );
    }
  }

  /**
   * Emits an approval-answer reaction.
   *
   * @param {ReactionAddedEvent} event - The event
   * @returns {void}
   */
  #onReaction(event) {
    const payload = normalizeReaction(event, this.#context());

    if (payload) {
      this.emit('reaction', payload);
    }
  }

  /**
   * Posts a message, remembering the thread it went to.
   *
   * @param {WebClient['apiCall']} call - Web API request
   * @param {string} chatId - Channel
   * @param {string} text - Slack mrkdwn
   * @param {string | null} threadTs - Thread to answer in
   * @returns {Promise<SentMessage>} Its id
   */
  async #post(call, chatId, text, threadTs) {
    const response = await call('chat.postMessage', {
      channel: chatId,
      text,
      mrkdwn: true,
      unfurl_links: false,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    const result = /** @type {{ channel?: string, ts?: string }} */ (response);
    const channel = String(result.channel ?? chatId);
    const messageId = encodeId(channel, String(result.ts));

    this.remember(messageId);

    if (threadTs) {
      await this.#rememberThread(encodeId(channel, threadTs));
    }

    return { messageId };
  }

  /**
   * Restores the threads the bot answered in.
   *
   * @returns {Promise<void>}
   */
  async #loadThreads() {
    const stored = await this.#kv.get(THREADS_KEY);

    this.#threads = new Set(
      Array.isArray(stored)
        ? stored.filter(item => typeof item === 'string')
        : []
    );
  }

  /**
   * Remembers a thread the bot answered in, across restarts.
   *
   * @param {string} root - Encoded id of the thread's first message
   * @returns {Promise<void>}
   */
  async #rememberThread(root) {
    if (this.#threads.has(root)) {
      return;
    }

    this.#threads.add(root);
    trimOldest(this.#threads, SLACK_THREADS_KEPT);

    try {
      await this.#kv.set(THREADS_KEY, [...this.#threads]);
    } catch (error) {
      this.#log.warn(
        { err: error },
        'slack thread not remembered across restarts'
      );
    }
  }
}

/**
 * Creates a Slack adapter.
 *
 * @param {PlatformOptions} options - Channel, secrets, kv, logger and an
 * optional Bolt override
 * @returns {SlackPlatform} The adapter, stopped
 */
export const createPlatform = options => new SlackPlatform(options);
