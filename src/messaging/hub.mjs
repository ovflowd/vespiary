import { notFound } from '#core/errors.mjs';
import { every, stopTimers } from '#core/schedule.mjs';
import { parseInput } from '#core/validation.mjs';

import { recordApprovalMessage } from './approval-notices.mjs';
import { sendDueBrief } from './brief.mjs';
import { channelWithoutGroup } from './channel-refusals.mjs';
import { ChannelSet } from './channels.mjs';
import {
  APPROVAL_MESSAGES_NAMESPACE,
  DEFAULT_INTERVALS,
  MESSAGE_MAP_TTL_MS,
  REQUEST_MESSAGE_NAMESPACE,
  TEST_TEXT,
  WEB_CHANNEL_ID,
} from './constants.mjs';
import { submitChatReply } from './direct-message.mjs';
import { formatMessage } from './format.mjs';
import { deliverInbox } from './notification-delivery.mjs';
import { createNotifier } from './notifier.mjs';
import { createOutboxDrain } from './outbox-drain.mjs';
import { prepareNotification, internalNotifySchema } from './outbox.mjs';
import { createProgressReporter } from './progress.mjs';
import { deliverPush } from './push/delivery.mjs';
import { createRateLimiter } from './ratelimit.mjs';
import { createReplyRelay } from './replies.mjs';
import { createRouter } from './router.mjs';
import { runDetached } from './task-runners.mjs';
import { createTranscriber } from './voice.mjs';
import { channelsWithWeb, pruneWebChat, webIdTaken } from './web-chat.mjs';

/** @import { PairingOptions } from './options.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ProgressReporter } from './progress.mjs' */
/**
 * @import {
 *   ChannelRuntime,
 *   ChannelView,
 *   DeliveryResult,
 *   FormatRequest,
 *   GroupInfo,
 *   HubOptions,
 *   Intervals,
 *   MemberInfo,
 *   MessagingSettings,
 *   OutboundInput,
 *   OutboundMessage,
 *   PairingInfo,
 *   PlatformMessage,
 *   ReplyOptions,
 *   Router,
 * } from './types.d.ts'
 */

/**
 * The leader's messaging runtime: one connection per enabled channel, inbound
 * routing, the outbox, reply relay, progress reporting and the daily brief.
 */
export class Hub {
  limiter;
  /** @type {ModuleContext} */
  #ctx;
  /** @type {Logger} */
  #log;
  /** @type {Intervals} */
  #intervals;
  /** @type {ChannelSet} */
  #channels;
  /** @type {MessagingSettings} */
  #messaging;
  /** @type {Settings['instance']} */
  #instance;
  #running = false;
  /** @type {(() => void)[]} */
  #unsubscribe = [];
  /** @type {NodeJS.Timeout[]} */
  #timers = [];
  /** @type {{ deliver: (message: OutboundMessage, done: Set<string>) => Promise<DeliveryResult> }} */
  #notifier;
  #digest;
  #push;
  /** @type {{ sweep: () => Promise<void> }} */
  #relay;
  /** @type {Router} */
  #router;
  /** @type {ProgressReporter} */
  #progress;
  /** @type {ReturnType<typeof createOutboxDrain>} */
  #drain;

  /**
   * Creates a hub; nothing connects until `start`.
   *
   * @param {ModuleContext} ctx - Module context
   * @param {HubOptions} [options] - Adapter overrides, intervals and
   * transcriber
   */
  constructor(ctx, options = {}) {
    const { services, events, paths, clock } = ctx;
    const log = ctx.log.child({ component: 'messaging' });
    const defaults = services.settings.defaults();

    this.#ctx = ctx;
    this.#log = log;
    this.#intervals = { ...DEFAULT_INTERVALS, ...options.intervals };
    this.#messaging = defaults.messaging;
    this.#instance = defaults.instance;
    this.limiter = createRateLimiter(clock);
    const deps = { services, hub: this, clock, log, leading: this.leading };
    const transcriber =
      options.transcriber ??
      createTranscriber({
        settings: this.#voiceSettings,
        /**
         * Resolves the transcription API key.
         *
         * @param {string | null} ref - Secret reference
         * @returns {Promise<string | null>} The plaintext, or null
         */
        resolveSecret: ref => services.secrets.resolve(ref),
      });

    this.#digest = deliverInbox.bind(null, deps);
    this.#push = deliverPush.bind(null, deps);
    this.#notifier = createNotifier(deps);
    this.#relay = createReplyRelay(deps);
    this.#router = createRouter({ ...deps, transcriber, paths });
    this.#channels = new ChannelSet({
      ctx,
      log,
      options,
      messaging: this.messagingSettings,
      running: this.#isRunning,
      router: this.#router,
      leading: this.leading,
    });
    this.#progress = createProgressReporter({
      ...deps,
      events,
      batchMs: this.#intervals.batchMs,
    });
    this.#drain = createOutboxDrain({
      services,
      clock,
      log,
      leading: this.leading,
      /**
       * Delivers one outbox message.
       *
       * @param {OutboundMessage} message - The message
       * @param {Set<string>} done - Delivered targets; updated in place
       * @returns {Promise<DeliveryResult>} What was sent and whether anything
       * is left
       */
      deliver: (message, done) => this.#notifier.deliver(message, done),
    });
  }

  /**
   * The messaging settings the hub last loaded.
   *
   * @returns {MessagingSettings} The settings
   */
  messagingSettings = () => this.#messaging;

  /**
   * Leader-only side effects (sending, typing requests in) check this first: a
   * deposed leader must not act twice.
   *
   * @returns {Promise<boolean>} True while the hub runs on the current leader
   */
  leading = async () => {
    if (!this.#running) {
      return false;
    }

    const leader = await this.#ctx.verifyLeader();
    return leader && this.#running;
  };

  /**
   * Every running channel.
   *
   * @returns {ChannelRuntime[]} The runtimes
   */
  runtimes() {
    return this.#channels.all();
  }

  /**
   * One running channel.
   *
   * @param {string} id - Channel id
   * @returns {ChannelRuntime | null} Its runtime, or null when it is not
   * running
   */
  runtime(id) {
    return this.#channels.get(id);
  }

  /** @returns {Router} The router, exposed for tests that feed platform events directly */
  get router() {
    return this.#router;
  }

  /** @returns {ProgressReporter} The progress reporter */
  get progress() {
    return this.#progress;
  }

  /**
   * Formats a message for a channel, with its issue link base and the instance
   * time zone.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {FormatRequest} message - Kind, text and optional ref, title and
   * header
   * @returns {string} The finished message
   */
  format(runtime, message) {
    const { issueBase } = runtime.config.options;

    return formatMessage(runtime.config.platform, {
      kind: message.kind,
      text: message.text,
      ref: message.ref ?? null,
      title: message.title ?? null,
      header: message.header,
      at: this.#ctx.clock.now(),
      timezone: this.#instance.timezone,
      issueBase:
        typeof issueBase === 'string' && issueBase !== ''
          ? issueBase
          : this.#instance.issueBase,
    });
  }

  /**
   * Answers in the chat the message came from: privately for a DM, quoting it
   * in the group.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {PlatformMessage} message - The message answered
   * @param {string} text - The answer
   * @param {ReplyOptions} [options] - Kind and header
   * @returns {Promise<boolean>} True when it was sent
   */
  async reply(runtime, message, text, options = {}) {
    const { platform } = runtime;

    if (!platform) {
      return false;
    }

    const lead = await this.leading();

    if (!lead) {
      return false;
    }

    const body = this.format(runtime, {
      kind: options.kind ?? 'info',
      text,
      header: options.header ?? false,
    });

    try {
      await submitChatReply(
        {
          services: this.#ctx.services,
          hub: this,
          clock: this.#ctx.clock,
          log: this.#log,
        },
        { runtime, message, body, options }
      );
    } catch (error) {
      runtime.stats.failed += 1;
      this.#log.warn({ err: error, channel: runtime.id }, 'chat reply failed');

      return false;
    }

    runtime.stats.sent += 1;

    return true;
  }

  /**
   * Reacts to a message, where the platform can.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {{ chatId: string, messageId: string }} message - The message
   * @param {string} emoji - The reaction
   * @returns {Promise<boolean>} True when the reaction was set
   */
  async react(runtime, message, emoji) {
    if (!runtime.platform?.capabilities.reactions) {
      return false;
    }

    try {
      return await runtime.platform.react({
        chatId: message.chatId,
        messageId: message.messageId,
        emoji,
      });
    } catch (error) {
      this.#log.debug({ err: error, channel: runtime.id }, 'reaction failed');

      return false;
    }
  }

  /**
   * Remembers which chat message announced an approval, so quotes and reactions
   * on it can answer it.
   *
   * @param {ChannelRuntime} runtime - The channel it went to
   * @param {OutboundMessage} message - The message sent
   * @param {string} messageId - Its id on the platform
   * @param {{ dm?: boolean }} [options] - Whether it went privately
   * @returns {Promise<void>}
   */
  async recordSent(runtime, message, messageId, options = {}) {
    await recordApprovalMessage(this.#ctx.services, {
      runtime,
      message,
      messageId,
      dm: options.dm ?? false,
    });
  }

  /**
   * Delivers at once, without the outbox (progress batches, acknowledgements).
   *
   * @param {OutboundInput} input - The message, validated here
   * @returns {Promise<DeliveryResult>} What was sent and whether anything is
   * left
   */
  async notifyNow(input) {
    const message = parseInput(internalNotifySchema, input, 'notification');
    const lead = await this.leading();

    if (!lead) {
      return { pending: false, retryAt: null, sent: 0 };
    }

    const prepared = await prepareNotification(this.#ctx.services, message);
    return this.#notifier.deliver(prepared, new Set());
  }

  /**
   * Delivers the outbox entries that are due; concurrent callers share the
   * pass.
   *
   * @returns {Promise<void>}
   */
  drainOutbox() {
    return this.#drain.run();
  }

  /**
   * Sends the orchestrator's undelivered chat replies.
   *
   * @returns {Promise<void>}
   */
  sweepReplies() {
    return this.#relay.sweep();
  }

  /**
   * Queues the daily brief when it is due.
   *
   * @returns {Promise<boolean>} True when a brief was queued
   */
  sendBrief() {
    return sendDueBrief(this.#ctx.services, {
      now: this.#ctx.clock.now(),
      timezone: this.#instance.timezone,
      dailyBrief: this.#messaging.progress.dailyBrief,
    });
  }

  /**
   * Brings the running channels in line with the settings.
   *
   * @returns {Promise<void>}
   */
  reconcile() {
    return this.#channels.serialized(async () => {
      if (!this.#running) {
        return;
      }

      await this.#loadSettings();

      if (this.#messaging.web.enabled && webIdTaken(this.#messaging)) {
        this.#log.warn(
          `rename channel ${WEB_CHANNEL_ID} to run the dashboard chat`
        );
      }

      await this.#channels.reconcile(channelsWithWeb(this.#messaging));
    }, 'reconcile failed');
  }

  /**
   * Restarts channels whose adapter gave up, with backoff.
   *
   * @returns {Promise<void>}
   */
  supervise() {
    return this.#channels.serialized(
      () => this.#channels.supervise(),
      'channel supervision failed'
    );
  }

  /**
   * Loads the settings, subscribes to the bus, starts the background loops and
   * connects the channels.
   *
   * @returns {Promise<void>}
   */
  async start() {
    const { events } = this.#ctx;

    this.#running = true;
    await this.#loadSettings();
    this.#unsubscribe.push(
      events.on('settings.changed', event => {
        const { section } = event.data;

        if (section === 'messaging' || section === 'instance') {
          void this.reconcile();
        }
      }),
      events.on('integration.terms', () => {
        void this.reconcile();
      }),
      events.on('request.replied', () => this.#sweepInBackground())
    );
    this.#progress.start();
    this.#startLoops();
    await this.reconcile();
  }

  /**
   * Stops the loops and every channel, waiting for the work already taken.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.#running = false;

    for (const off of this.#unsubscribe.splice(0)) {
      off();
    }

    const loops = stopTimers(this.#timers.splice(0));

    await this.#channels.idle();
    // A progress batch may be waiting for an adapter to cancel a DM lookup.
    await Promise.all([this.#progress.stop(), this.#channels.stopAll()]);
    await this.#drain.idle().catch(error => {
      this.#log.warn({ err: error }, 'messaging outbox failed during shutdown');
    });
    await loops;
  }

  /**
   * Every configured channel (enabled or not) with its live status.
   *
   * @returns {ChannelView[]} The channel views
   */
  list() {
    return channelsWithWeb(this.#messaging).map(c => this.describe(c.id));
  }

  /**
   * One configured channel with its live status.
   *
   * @param {string} id - Channel id
   * @returns {ChannelView} Its view
   */
  describe(id) {
    const config = channelsWithWeb(this.#messaging).find(c => c.id === id);

    if (!config) {
      throw notFound(`messaging channel ${id} not found`);
    }

    return this.#channels.describe(config);
  }

  /**
   * Sends a test message to a channel's group.
   *
   * @param {string} id - Channel id
   * @param {string | null} [text] - Custom text
   * @returns {Promise<{ ok: true, messageId: string }>} The message sent
   */
  async test(id, text) {
    const { runtime, platform } = this.#channels.requireConnected(id);

    if (!runtime.config.group) {
      throw channelWithoutGroup(id);
    }

    const body = this.format(runtime, {
      kind: 'test',
      text: text ?? TEST_TEXT,
    });
    const sent = await platform.sendGroup({ text: body });

    runtime.stats.sent += 1;

    return { ok: true, messageId: sent.messageId };
  }

  /**
   * Opens a pairing window on a channel that pairs (WhatsApp).
   *
   * @param {string} id - Channel id
   * @param {PairingOptions} [options] - Phone number for a pairing
   * code instead of a QR
   * @returns {Promise<PairingInfo>} The QR or code to show
   */
  async pair(id, options = {}) {
    return this.#channels.pair(id, options);
  }

  /**
   * The current QR or pairing code, without side effects.
   *
   * @param {string} id - Channel id
   * @returns {PairingInfo} The pairing state
   */
  qr(id) {
    return this.#channels.pairingState(id);
  }

  /**
   * The groups the bot can post in.
   *
   * @param {string} id - Channel id
   * @returns {Promise<GroupInfo[]>} The groups
   */
  async groups(id) {
    const { platform } = this.#channels.requireConnected(id);

    return platform.listGroups();
  }

  /**
   * The members of the channel's group.
   *
   * @param {string} id - Channel id
   * @returns {Promise<MemberInfo[]>} The members
   */
  async members(id) {
    const { platform } = this.#channels.requireConnected(id);

    return platform.listMembers();
  }

  /**
   * Starts a stopped channel, and restarts one whose adapter gave up (error),
   * at once.
   *
   * @param {string} id - Channel id
   * @returns {Promise<ChannelView>} The channel afterwards
   */
  async connect(id) {
    await this.#channels.connect(id);

    return this.describe(id);
  }

  /**
   * Stops a channel until `connect` (or a restart).
   *
   * @param {string} id - Channel id
   * @returns {Promise<ChannelView>} The channel afterwards
   */
  async disconnect(id) {
    await this.#channels.disconnect(id);

    return this.describe(id);
  }

  /**
   * Forgets a channel's linked session (WhatsApp).
   *
   * @param {string} id - Channel id
   * @returns {Promise<ChannelView>} The channel afterwards
   */
  async logout(id) {
    await this.#channels.logout(id);

    return this.describe(id);
  }

  /**
   * Whether the hub runs.
   *
   * @returns {boolean} True between `start` and `stop`
   */
  #isRunning = () => this.#running;

  /**
   * The voice settings, for the transcriber.
   *
   * @returns {Promise<MessagingSettings['voice']>} The current voice settings
   */
  #voiceSettings = async () => this.#messaging.voice;

  /**
   * Reloads the messaging and instance settings.
   *
   * @returns {Promise<void>}
   */
  async #loadSettings() {
    const { settings } = this.#ctx.services;

    this.#messaging = await settings.get('messaging');
    this.#instance = await settings.get('instance');
  }

  /**
   * Sweeps the reply relay without waiting for it.
   *
   * @returns {void}
   */
  #sweepInBackground() {
    runDetached(
      () => this.#relay.sweep(),
      error => this.#log.warn({ err: error }, 'reply relay failed')
    );
  }

  /**
   * Starts the periodic loops: outbox, reply relay, brief, supervision and
   * pruning.
   *
   * @returns {void}
   */
  #startLoops() {
    const { outboxMs, repliesMs, briefMs, superviseMs, pruneMs } =
      this.#intervals;

    this.#repeat('outbox', () => this.drainOutbox(), outboxMs);
    this.#repeat('reply relay', () => this.sweepReplies(), repliesMs);
    this.#repeat('daily brief', () => this.sendBrief(), briefMs);
    this.#repeat('inbox', this.#digest, 60000);
    this.#repeat('push', this.#push, 60000);
    this.#repeat('channel supervision', () => this.supervise(), superviseMs);
    this.#repeat('map pruning', () => this.#pruneMessageMaps(), pruneMs);
  }

  /**
   * Runs `task` every `ms`, skipping a tick while the previous run is still
   * going.
   *
   * @param {string} name - Named in the failure log
   * @param {() => Promise<unknown>} task - The work
   * @param {number} ms - Interval
   * @returns {void}
   */
  #repeat(name, task, ms) {
    this.#timers.push(
      every(ms, task, error =>
        this.#log.warn({ err: error }, `messaging ${name} failed`)
      )
    );
  }

  /**
   * Forgets which chat message started a request or announced an approval, once
   * it is a month old, and the dashboard chat past its retention, unless that
   * was set by a newer version and cannot be read here.
   *
   * @returns {Promise<void>}
   */
  async #pruneMessageMaps() {
    const before = this.#ctx.clock.now() - MESSAGE_MAP_TTL_MS;
    const { kv, settings } = this.#ctx.services;

    await kv.prune(REQUEST_MESSAGE_NAMESPACE, before);
    await kv.prune(APPROVAL_MESSAGES_NAMESPACE, before);

    const { value, unreadable } = await settings.entry('messaging');

    if (!unreadable) {
      await pruneWebChat({ ...this.#ctx, log: this.#log }, value);
    }
  }
}

/**
 * Creates the leader's messaging hub.
 *
 * @param {ModuleContext} ctx - Module context
 * @param {HubOptions} [options] - Adapter overrides, intervals and transcriber
 * @returns {Hub} The hub, not started yet
 */
export const createHub = (ctx, options = {}) => new Hub(ctx, options);
