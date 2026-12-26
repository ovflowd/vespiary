import { forbidden, invalid, unavailable } from '#core/errors.mjs';
import { scrubError } from '#core/scrub.mjs';
import { redactUserinfo } from '#core/url.mjs';

import { SUBMISSION_TIMEOUT_MS, TELEGRAM_API_ROOT } from '../constants.mjs';
import { runDetached } from '../task-runners.mjs';
import { telegramApiRoot } from '../telegram-api.mjs';
import { PlatformBase, sendDirectly } from './base.mjs';
import {
  decodeId,
  displayName,
  encodeId,
  errorCode,
  normalizeMessage,
  normalizeReaction,
  plain,
} from './telegram-events.mjs';

/** @import { Bot, BotError, Context, Transformer } from 'grammy' */
/**
 * @import {
 *   Chat,
 *   ChatMember,
 *   Message,
 *   MessageReactionUpdated,
 * } from 'grammy/types'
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
 *   ScopedKv,
 *   SentMessage,
 *   UserNames,
 * } from '../types.d.ts'
 */
/** @import { BotAccount, FileSource } from './telegram-events.mjs' */

const ALLOWED_UPDATES = /** @type {const} */ ([
  'message',
  'message_reaction',
  'my_chat_member',
]);
/**
 * Bots may only react with Telegram's fixed set; "received" becomes 👀 there.
 */
const REACTION_MAP = new Map([['📨', '👀']]);
const ALLOWED_REACTIONS = new Set(['👍', '👎', '👀', '👌', '🔥', '🎉']);
const PARSE_ERROR = /parse entities/i;
const MENTION_UNSAFE = /[<>&"]/g;
const HTTP_ADDRESS = /^https?:\/\//i;

/**
 * A native signal for grammY, which accepts it but types signals using
 * abort-controller.
 *
 * @param {AbortSignal} signal - The signal
 * @returns {Parameters<Bot['init']>[0]} The same signal
 */
const asGrammySignal = signal =>
  /** @type {Parameters<Bot['init']>[0]} */ (/** @type {unknown} */ (signal));

/**
 * Masks the address in the error of a failed request: it holds the bot token
 * and maybe a login, and such errors are logged.
 *
 * @type {Transformer}
 */
const maskAddress = async (call, method, payload, signal) => {
  try {
    const answer = await call(method, payload, signal);

    return answer;
  } catch (error) {
    const failure = /** @type {{ error: unknown }} */ (error);

    // The same error, since grammY retries only its own class.
    failure.error = scrubError(failure.error);

    throw failure;
  }
};

/**
 * Telegram through grammY, long polling (no public URL). The bot must be a
 * member of the group; reactions need it to be an administrator, and private
 * chats need the person to have started the bot once.
 *
 * @implements {Platform}
 */
class TelegramPlatform extends PlatformBase {
  platform = /** @type {const} */ ('telegram');
  capabilities = { reactions: true, pairing: false, members: true };
  /** @type {ChannelConfig} */
  #channel;
  /** @type {ScopedKv} */
  #kv;
  /** @type {Logger} */
  #log;
  /** @type {any} */
  #lib;
  /** @type {Bot | null} */
  #bot = null;
  /** @type {BotAccount | null} */
  #me = null;
  /** @type {FileSource} */
  #files;

  /**
   * Creates a stopped adapter.
   *
   * @param {PlatformOptions} options - Channel, secrets, kv, logger and an
   * optional grammY override
   */
  constructor({ channel, secrets, kv, log, lib }) {
    super();
    this.#channel = channel;
    this.#kv = kv;
    this.#log = log;
    this.#lib = lib;
    this.#files = {
      /**
       * The running bot.
       *
       * @returns {Bot | null} The bot, or null while stopped
       */
      bot: () => this.#bot,
      token: secrets.botToken ?? '',
      apiRoot: telegramApiRoot(channel.options),
    };
  }

  /**
   * Checks the token, then starts long polling in the background.
   *
   * @returns {Promise<void>}
   */
  async start() {
    const { apiRoot, token } = this.#files;
    let library = this.#lib;

    if (!HTTP_ADDRESS.test(apiRoot)) {
      this.setStatus('error', 'apiRoot must start with http:// or https://');

      return;
    }

    this.setStatus('connecting');

    if (!library) {
      library = await import('grammy');
    }

    // Stopped while grammY loaded.
    if (this.status().status !== 'connecting') {
      return;
    }

    /** @type {Bot} */
    const bot = new library.Bot(token, {
      // A redirect would take the token and the messages to another server.
      client: { apiRoot, baseFetchConfig: { redirect: 'error' } },
    });

    this.#bot = bot;
    bot.api.config.use(maskAddress);
    bot.catch((/** @type {BotError} */ error) =>
      this.#log.warn({ err: error.error ?? error }, 'telegram update failed')
    );
    bot.use((/** @type {Context} */ ctx) => this.#onUpdate(ctx));

    const ready = await this.#init(bot);

    if (ready) {
      this.#poll(bot);
    }
  }

  /**
   * Stops long polling and drops the bot.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const bot = this.#bot;

    this.#bot = null;

    if (bot?.isRunning?.()) {
      await bot.stop();
    }

    this.setStatus('stopped');
  }

  /**
   * Posts in the group, tagging mentioned people.
   *
   * @param {GroupMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendGroup({ text, mentions = [], replyTo = null }) {
    if (!this.#bot) {
      throw invalid('telegram channel is not running');
    }

    const { group } = this.#channel;

    if (!group) {
      throw invalid(`channel ${this.#channel.id} has no group`);
    }

    const tags = mentions.map(
      mention =>
        `<a href="tg://user?id=${encodeURIComponent(mention.platformId)}">${mention.name.replaceAll(MENTION_UNSAFE, '')}</a>`
    );
    const body = tags.length ? `${text}\n${tags.join(' ')}` : text;
    const extra = replyTo
      ? {
          reply_parameters: {
            message_id: decodeId(replyTo).messageId,
            allow_sending_without_reply: true,
          },
        }
      : {};
    const messageId = await this.#send(group, body, extra);

    this.remember(messageId);

    return { messageId };
  }

  /**
   * Messages a person privately; they must have started the bot.
   *
   * @param {DirectMessage} message - The message
   * @returns {Promise<SentMessage>} Its id
   */
  async sendDm({ to, text, dispatch }) {
    if (!this.#bot) {
      throw invalid('telegram channel is not running');
    }

    const messageId = await this.#send(to, text, {}, dispatch);

    this.remember(messageId);

    return { messageId };
  }

  /**
   * Reacts with one of the emoji Telegram lets bots use.
   *
   * @param {ReactionRequest} reaction - The reaction
   * @returns {Promise<boolean>} True when it was set
   */
  async react({ messageId, emoji }) {
    if (!this.#bot) {
      return false;
    }

    const wanted = REACTION_MAP.get(emoji) ?? emoji;

    if (!ALLOWED_REACTIONS.has(wanted)) {
      return false;
    }

    const target = decodeId(messageId);

    try {
      await this.#bot.api.setMessageReaction(target.chatId, target.messageId, [
        { type: 'emoji', emoji: /** @type {any} */ (wanted) },
      ]);

      return true;
    } catch (error) {
      this.#log.debug({ err: error }, 'telegram reaction failed');

      return false;
    }
  }

  /**
   * The groups the bot has seen (the Bot API cannot list them).
   *
   * @returns {Promise<GroupInfo[]>} The groups, by name
   */
  async listGroups() {
    const chats = await this.#kv.get('chats');

    return Object.entries(chats ?? {})
      .map(
        ([id, chat]) =>
          /** @type {GroupInfo} */ ({ id, name: String(chat.name), size: null })
      )
      .toSorted((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The group's administrators (the Bot API cannot list every member).
   *
   * @returns {Promise<MemberInfo[]>} The human administrators
   */
  async listMembers() {
    const { group } = this.#channel;

    if (!this.#bot || !group) {
      return [];
    }

    const admins = await this.#bot.api.getChatAdministrators(group);

    return admins
      .filter((/** @type {ChatMember} */ member) => !member.user.is_bot)
      .map((/** @type {ChatMember} */ member) => ({
        platformId: String(member.user.id),
        displayName: displayName(member.user),
        admin: true,
      }));
  }

  /**
   * What Telegram calls a user who has talked to the bot; it knows no one
   * else.
   *
   * @param {string} platformId - The user id
   * @returns {Promise<UserNames | null>} The names, or null when not connected
   */
  async describeUser(platformId) {
    if (!this.#bot) {
      return null;
    }

    const chat = await this.#bot.api.getChat(platformId);

    return {
      displayName:
        [chat.first_name, chat.last_name].filter(Boolean).join(' ') || null,
      username: chat.username ?? null,
    };
  }

  /**
   * Checks the token and learns the bot's account.
   *
   * @param {Bot} bot - The new bot
   * @returns {Promise<boolean>} False when the server refused the token or
   * gave no usable answer, or the channel was stopped meanwhile
   */
  async #init(bot) {
    // grammY retries without end, and only a start that ends shows an error and
    // is tried again.
    const limit = AbortSignal.timeout(SUBMISSION_TIMEOUT_MS);

    try {
      await bot.init(asGrammySignal(limit));
    } catch (error) {
      if (this.#bot !== bot) {
        return false;
      }

      // 401 is a well-formed token Telegram does not know; a malformed one
      // answers 404.
      const code = errorCode(error);
      const refused = code === 401 || code === 404;
      let detail = String(error);

      if (refused) {
        detail = 'invalid bot token (check it with @BotFather)';
      } else if (limit.aborted) {
        detail = `no usable answer from ${redactUserinfo(this.#files.apiRoot)}`;
      }

      this.setStatus('error', detail, refused ? 'credentials' : null);
      this.#bot = null;

      return false;
    }

    if (this.#bot !== bot) {
      return false;
    }

    const account = {
      id: bot.botInfo.id,
      username: bot.botInfo.username ?? String(bot.botInfo.id),
    };

    this.#me = account;
    this.setAccount(`@${account.username}`);

    return true;
  }

  /**
   * Starts long polling; it runs until `stop`, and a failure shows in the
   * status.
   *
   * @param {Bot} bot - The initialized bot
   * @returns {void}
   */
  #poll(bot) {
    const { apiRoot } = this.#files;
    const server =
      apiRoot === TELEGRAM_API_ROOT
        ? null
        : `through ${redactUserinfo(apiRoot)}`;

    runDetached(
      () =>
        bot.start({
          allowed_updates: ALLOWED_UPDATES,
          drop_pending_updates: false,
          /**
           * Reports the connection once polling runs, and a server that is not
           * Telegram's.
           *
           * @returns {void}
           */
          onStart: () => this.setStatus('connected', server),
        }),
      error => {
        const detail =
          errorCode(error) === 409
            ? 'another process is polling this bot token'
            : String(error);

        this.setStatus('error', detail);
      }
    );
  }

  /**
   * Routes one update to the message, reaction or membership handler.
   *
   * @param {Context} ctx - The update context
   * @returns {Promise<void>}
   */
  async #onUpdate({ update }) {
    if (update.message) {
      await this.#onMessage(update.message);
    } else if (update.message_reaction) {
      this.#onReaction(update.message_reaction);
    } else if (update.my_chat_member) {
      await this.#recordChat(update.my_chat_member.chat);
    }
  }

  /**
   * Remembers a group the bot is in, for `listGroups`.
   *
   * @param {Chat} chat - The chat
   * @returns {Promise<void>}
   */
  async #recordChat(chat) {
    if (chat.type === 'private') {
      return;
    }

    const stored = await this.#kv.get('chats');
    const chats = stored ?? {};
    const name = chat.title || String(chat.id);

    if (chats[chat.id]?.name === name) {
      return;
    }

    chats[chat.id] = { name, type: chat.type };
    await this.#kv.set('chats', chats);
  }

  /**
   * Emits a person's message in the group or a private chat.
   *
   * @param {Message} message - The message
   * @returns {Promise<void>}
   */
  async #onMessage(message) {
    if (!message?.from || message.from.is_bot) {
      return;
    }

    const isDm = message.chat.type === 'private';

    if (!isDm) {
      await this.#recordChat(message.chat);
    }

    if (!isDm && String(message.chat.id) !== this.#channel.group) {
      return;
    }

    if (message.migrate_to_chat_id) {
      this.#log.warn(
        {
          channel: this.#channel.id,
          newGroup: String(message.migrate_to_chat_id),
        },
        'the Telegram group became a supergroup with a new id: point the channel at it with `vespiary messaging use-group`'
      );

      return;
    }

    this.emit(
      'message',
      normalizeMessage(
        /** @type {Message & { from: NonNullable<Message['from']> }} */ (
          message
        ),
        { me: this.#me, source: this.#files }
      )
    );
  }

  /**
   * Emits a person's reaction in the group or a private chat.
   *
   * @param {MessageReactionUpdated} reaction - The update
   * @returns {void}
   */
  #onReaction(reaction) {
    if (!reaction?.user || reaction.user.is_bot) {
      return;
    }

    const isDm = reaction.chat.type === 'private';

    if (!isDm && String(reaction.chat.id) !== this.#channel.group) {
      return;
    }

    const payload = normalizeReaction(
      /** @type {MessageReactionUpdated & { user: NonNullable<MessageReactionUpdated['user']> }} */ (
        reaction
      )
    );

    if (payload) {
      this.emit('reaction', payload);
    }
  }

  /**
   * Sends HTML; if Telegram rejects the markup, the same text goes out plain
   * rather than not at all.
   *
   * @param {string} chatId - Chat
   * @param {string} text - Telegram HTML
   * @param {Record<string, unknown>} [extra] - More sendMessage options
   * @param {DirectMessage['dispatch']} [dispatch] - Guard for each attempt
   * @returns {Promise<string>} The message id
   */
  async #send(chatId, text, extra = {}, dispatch = sendDirectly) {
    const bot = this.#bot;

    if (!bot) {
      throw unavailable('telegram channel is not running');
    }

    const deadline = AbortSignal.timeout(SUBMISSION_TIMEOUT_MS);
    const signal = asGrammySignal(deadline);
    /**
     * Bounds the HTTP request while allowing a submitted message to finish.
     * @param {string} body - Text to submit
     * @param {Record<string, unknown>} options - Telegram message options
     * @returns {Promise<Message.TextMessage>} The result
     * of the send
     */
    const send = (body, options) =>
      dispatch(() => {
        if (this.#bot !== bot) {
          throw unavailable('Messaging delivery is interrupted');
        }
        deadline.throwIfAborted();
        return bot.api.sendMessage(chatId, body, options, signal);
      });

    try {
      const sent = await send(text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...extra,
      });

      return encodeId(chatId, sent.message_id);
    } catch (error) {
      if (errorCode(error) === 403) {
        throw forbidden(
          'Telegram refused the chat (the person has not started the bot)',
          error
        );
      }

      if (
        errorCode(error) !== 400 ||
        !PARSE_ERROR.test(String(/** @type {Error} */ (error).message))
      ) {
        throw error;
      }

      const sent = await send(plain(text), extra);

      return encodeId(chatId, sent.message_id);
    }
  }
}

/**
 * Creates a Telegram adapter.
 *
 * @param {PlatformOptions} options - Channel, secrets, kv, logger and an
 * optional grammY override
 * @returns {TelegramPlatform} The adapter, stopped
 */
export const createPlatform = options => new TelegramPlatform(options);
