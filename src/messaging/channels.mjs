import { notFound } from '#core/errors.mjs';
import { withTimeout } from '#core/schedule.mjs';
import { untilStoreAnswers } from '#store/until-answers.mjs';

import {
  channelDisabled,
  channelNotConnected,
  channelPaired,
  channelUnpaired,
  noPairing,
} from './channel-refusals.mjs';
import {
  canPair,
  channelView,
  createRuntime,
  fingerprintOf,
  identitiesOn,
  isLinked,
  prepareStart,
  restartDelay,
  startAdapter,
  statusOf,
  stopAdapter,
} from './channel-runtime.mjs';
import { sameStatus } from './channel-status.mjs';
import {
  CHANNEL_KV_PREFIX,
  PLATFORM_STOP_MS,
  WEB_CHANNEL_ID,
} from './constants.mjs';
import { routeInbound } from './inbound.mjs';
import { loadPlatformFactory, PLATFORM_SPECS } from './platforms/index.mjs';
import { createScopedKv } from './scoped-kv.mjs';
import { runAfter, runDetached, settle } from './task-runners.mjs';

/** @import { PairingOptions } from './options.d.ts' */
/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ChannelConfig,
 *   ChannelRuntime,
 *   ChannelStatus,
 *   ChannelView,
 *   HubOptions,
 *   MessagingSettings,
 *   PairingInfo,
 *   PairingPlatform,
 *   Platform,
 *   PlatformFactory,
 *   PlatformName,
 *   Router,
 *   StatusInfo,
 *   StatusReason,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} ChannelSetDeps
 * @property {ModuleContext} ctx - Services, paths and clock
 * @property {Logger} log - The hub's logger
 * @property {HubOptions} options - Adapter overrides
 * @property {() => MessagingSettings} messaging - The settings the hub last
 * loaded
 * @property {() => boolean} running - Whether the hub runs
 * @property {Router} router - Handles inbound messages and reactions
 * @property {() => Promise<boolean>} leading - Whether this node still leads
 */

/**
 * The leader's connections: one runtime per enabled channel. Changes run one at
 * a time, but the starts they make go on in the background.
 */
export class ChannelSet {
  /** @type {ChannelSetDeps} */
  #deps;
  /** @type {Map<string, ChannelRuntime>} */
  #runtimes = new Map();
  /** @type {Promise<void>} */
  #tail = Promise.resolve();

  /**
   * Creates an empty channel set.
   *
   * @param {ChannelSetDeps} deps - Context, logger, options and the hub's
   * callbacks
   */
  constructor(deps) {
    this.#deps = deps;
  }

  /**
   * Every running channel. The dashboard chat comes last, so a private
   * message goes there only for someone no other channel reaches.
   *
   * @returns {ChannelRuntime[]} The runtimes, in start order
   */
  all() {
    const all = [...this.#runtimes.values()];

    return [
      ...all.filter(runtime => runtime.id !== WEB_CHANNEL_ID),
      ...all.filter(runtime => runtime.id === WEB_CHANNEL_ID),
    ];
  }

  /**
   * One running channel.
   *
   * @param {string} id - Channel id
   * @returns {ChannelRuntime | null} Its runtime, or null when it is not
   * running
   */
  get(id) {
    return this.#runtimes.get(id) ?? null;
  }

  /**
   * Runs channel changes one at a time: settings changes, `connect` and the
   * supervisor all go through here. The starts they make go on in the
   * background. While the database is away, one waits for it.
   *
   * @param {() => Promise<void>} task - The work, which may run more than once
   * @param {string} failure - Logged when it fails
   * @returns {Promise<void>}
   */
  serialized(task, failure) {
    const { log, running: wanted } = this.#deps;
    this.#tail = runAfter(
      this.#tail,
      () => untilStoreAnswers(task, { log, failure, wanted }),
      error => log.error({ err: error }, failure)
    );

    return this.#tail;
  }

  /**
   * Waits for the changes queued so far, not for the starts they make.
   *
   * @returns {Promise<void>}
   */
  idle() {
    return this.#tail;
  }

  /**
   * Brings the running channels in line with the settings: changed ones
   * restart, unless an admin disconnected them, removed ones stop, new ones
   * start.
   *
   * @param {ChannelConfig[]} channels - Every configured channel
   * @returns {Promise<void>}
   */
  async reconcile(channels) {
    const wanted = new Map(
      channels
        .filter(channel => channel.enabled)
        .map(channel => [channel.id, channel])
    );

    for (const runtime of this.#runtimes.values()) {
      const next = wanted.get(runtime.id);

      if (next && fingerprintOf(next) === runtime.fingerprint) {
        runtime.config = next;
        if (runtime.awaitingReview && !runtime.manualDown) {
          await this.restart(runtime);
        }
        continue;
      }

      await this.stopPlatform(runtime);

      if (!next) {
        this.#runtimes.delete(runtime.id);
      }
    }

    for (const config of wanted.values()) {
      const replaced = this.#runtimes.get(config.id);

      if (replaced?.fingerprint !== fingerprintOf(config)) {
        const now = this.#deps.ctx.clock.now();
        const runtime = createRuntime(config, now, replaced);

        this.#runtimes.set(config.id, runtime);
        this.#launch(runtime);
      }
    }
  }

  /**
   * Restarts the channels whose adapter gave up (a network blip at boot, a dead
   * poller) once their backoff ran out.
   *
   * @returns {Promise<void>}
   */
  async supervise() {
    const { ctx, log, running } = this.#deps;

    for (const runtime of this.#runtimes.values()) {
      const due =
        runtime.restartAt !== null && runtime.restartAt <= ctx.clock.now();

      if (!running() || runtime.manualDown || !due) {
        continue;
      }

      if (statusOf(runtime).status !== 'error') {
        runtime.restartAt = null;
        continue;
      }

      runtime.restarts += 1;
      log.info(
        { channel: runtime.id, attempt: runtime.restarts },
        'restarting messaging channel after an error'
      );
      await this.restart(runtime);
    }
  }

  /**
   * Stops a channel and starts it in the background, unless it was replaced or
   * removed meanwhile.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @returns {Promise<void>}
   */
  async restart(runtime) {
    if (this.#runtimes.get(runtime.id) !== runtime) {
      return;
    }

    runtime.restartAt = null;
    await this.stopPlatform(runtime);
    this.#launch(runtime);
  }

  /**
   * Stops a channel's adapter, or the start that has none yet, and records it
   * as stopped.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @returns {Promise<void>}
   */
  async stopPlatform(runtime) {
    const { platform, start } = runtime;

    start.stopped = true;
    runtime.platform = null;

    if (platform) {
      await stopAdapter(platform, runtime.id, this.#deps.log);
    }

    // A disconnect waits in no queue: the channel may run again by now.
    if (runtime.start === start) {
      await this.#setStatus(
        runtime,
        'stopped',
        runtime.manualDown ? 'disconnected by an admin' : null
      );
    }
  }

  /**
   * Stops every channel and waits for their inbound work, then forgets them.
   *
   * @returns {Promise<void>}
   */
  async stopAll() {
    await Promise.all(this.all().map(runtime => this.#stopAndDrain(runtime)));
    this.#runtimes.clear();
  }

  /**
   * Stops a channel, then waits (boundedly) for the inbound work it already
   * took.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @returns {Promise<void>}
   */
  async #stopAndDrain(runtime) {
    await this.stopPlatform(runtime);
    await withTimeout(
      Promise.all([runtime.chain, runtime.forwards]),
      PLATFORM_STOP_MS
    );
  }

  /**
   * Starts a stopped channel, and restarts one whose adapter gave up (error),
   * at once.
   *
   * @param {string} id - Channel id
   * @returns {Promise<void>}
   */
  async connect(id) {
    const runtime = this.require(id);
    const { start } = runtime;

    runtime.manualDown = false;
    await this.serialized(async () => {
      const { status } = statusOf(runtime);

      if (!runtime.platform || status === 'error' || status === 'stopped') {
        await this.restart(runtime);
      }
    }, 'channel connect failed');

    // So the status answered is the new one, unless the start hangs.
    if (runtime.start !== start) {
      await withTimeout(runtime.start.over, PLATFORM_STOP_MS);
    }
  }

  /**
   * Stops a channel until `connect` (or a restart).
   *
   * @param {string} id - Channel id
   * @returns {Promise<void>}
   */
  async disconnect(id) {
    const runtime = this.require(id);

    runtime.manualDown = true;
    await this.stopPlatform(runtime);
  }

  /**
   * Opens a pairing window on a WhatsApp channel that is not paired yet.
   *
   * @param {string} id - Channel id
   * @param {PairingOptions} options - Phone number for a pairing
   * code instead of a QR
   * @returns {Promise<PairingInfo>} The QR or code to show
   * @throws {VespiaryError} E_CONFLICT when a phone is linked already
   */
  async pair(id, options) {
    const { runtime, platform } = this.#requirePairing(id);

    if (isLinked(statusOf(runtime))) {
      throw channelPaired(id);
    }

    return platform.pairing(options);
  }

  /**
   * The current QR or pairing code, without side effects.
   *
   * @param {string} id - Channel id
   * @returns {PairingInfo} The pairing state
   */
  pairingState(id) {
    return this.#requirePairing(id).platform.pairingState();
  }

  /**
   * Forgets a channel's linked session (WhatsApp).
   *
   * @param {string} id - Channel id
   * @returns {Promise<void>}
   * @throws {VespiaryError} E_CONFLICT when no phone is linked
   */
  async logout(id) {
    const { runtime, platform } = this.#requirePairing(id);

    if (!isLinked(statusOf(runtime))) {
      throw channelUnpaired(id);
    }

    await platform.logout();
  }

  /**
   * The running channel with this id.
   *
   * @param {string} id - Channel id
   * @returns {ChannelRuntime} Its runtime
   * @throws {VespiaryError} E_NOT_FOUND when unknown, E_CONFLICT when disabled
   */
  require(id) {
    const runtime = this.#runtimes.get(id);

    if (runtime) {
      return runtime;
    }

    const known = this.#deps
      .messaging()
      .channels.some(channel => channel.id === id);

    if (!known) {
      throw notFound(`messaging channel ${id} not found`);
    }

    throw channelDisabled(id);
  }

  /**
   * The running channel with this id, and its adapter.
   *
   * @param {string} id - Channel id
   * @returns {{ runtime: ChannelRuntime, platform: Platform }} Runtime and
   * adapter
   * @throws {VespiaryError} E_CONFLICT when the adapter is not running
   * (disconnected), E_UNAVAILABLE when it failed to start
   */
  requirePlatform(id) {
    const runtime = this.require(id);

    if (!runtime.platform) {
      throw channelNotConnected(id, runtime.status);
    }

    return { runtime, platform: runtime.platform };
  }

  /**
   * For calls that need the platform's API: an adapter that is not paired, in
   * error or still connecting answers them with nothing useful, so what to do
   * first is the answer instead.
   *
   * @param {string} id - Channel id
   * @returns {{ runtime: ChannelRuntime, platform: Platform }} Runtime and
   * connected adapter
   * @throws {VespiaryError} E_CONFLICT or E_UNAVAILABLE when it is not
   * connected (see `channelNotConnected`)
   */
  requireConnected(id) {
    const found = this.requirePlatform(id);
    const info = statusOf(found.runtime);

    if (info.status !== 'connected') {
      throw channelNotConnected(id, info);
    }

    return found;
  }

  /**
   * The running adapter of a channel whose platform pairs a device. A token
   * platform is refused whatever its state, even disabled, from its settings,
   * so the answer does not depend on the adapter in use.
   *
   * @param {string} id - Channel id
   * @returns {{ runtime: ChannelRuntime, platform: PairingPlatform }} Runtime
   * and adapter
   * @throws {VespiaryError} E_INVALID for a platform that does not pair
   */
  #requirePairing(id) {
    const config = this.#deps
      .messaging()
      .channels.find(channel => channel.id === id);

    if (config && !PLATFORM_SPECS[config.platform].pairs) {
      throw noPairing(config.platform);
    }

    const { runtime, platform } = this.requirePlatform(id);

    if (!canPair(platform)) {
      throw noPairing(platform.platform);
    }

    return { runtime, platform };
  }

  /**
   * A configured channel (enabled or not) with its live status.
   *
   * @param {ChannelConfig} config - Channel settings
   * @returns {ChannelView} The view
   */
  describe(config) {
    return channelView(config, this.#runtimes.get(config.id));
  }

  /**
   * Starts a channel in the background: a start may hang, which must hold up
   * neither the other channels nor a shutdown. Does nothing for a channel an
   * admin disconnected, or once the hub stops.
   *
   * @param {ChannelRuntime} runtime - The channel, stopped
   * @returns {void}
   */
  #launch(runtime) {
    if (runtime.manualDown || !this.#deps.running()) {
      return;
    }

    const start = { over: Promise.resolve(), stopped: false };

    runtime.start = start;
    start.over = settle(
      () => this.#startPlatform(runtime, start),
      error =>
        this.#deps.log.error(
          { err: error, channel: runtime.id },
          'channel start failed'
        )
    );
  }

  /**
   * The adapter factory for a platform: the override from the options, else the
   * bundled adapter, loaded lazily.
   *
   * @param {PlatformName} name - Platform
   * @returns {Promise<PlatformFactory>} The factory
   */
  async #factoryFor(name) {
    return this.#deps.options.factories?.[name] ?? loadPlatformFactory(name);
  }

  /**
   * Creates a channel's adapter and routes its events, as long as it is the
   * channel's current one.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {Record<string, string>} secrets - Its resolved secrets
   * @returns {Promise<Platform>} The adapter, not started yet
   */
  async #createPlatform(runtime, secrets) {
    const { ctx, log, options } = this.#deps;
    const { config } = runtime;
    const factory = await this.#factoryFor(config.platform);
    const platform = factory({
      channel: config,
      secrets,
      kv: createScopedKv(ctx.services.kv, `${CHANNEL_KV_PREFIX}${config.id}`),
      log: log.child({ channel: config.id, platform: config.platform }),
      paths: ctx.paths,
      lib: options.libs?.[config.platform],
      webChat: ctx.services.webChat,
      events: ctx.events,
      clock: ctx.clock,
      identities: identitiesOn.bind(null, ctx.services, config.platform),
    });
    platform.on('status', info => {
      if (runtime.platform === platform) {
        runDetached(
          () => this.#onStatus(runtime, info),
          error => log.warn({ err: error }, 'status event not recorded')
        );
      }
    });

    for (const event of /** @type {const} */ (['message', 'reaction'])) {
      platform.on(event, raw => {
        if (runtime.platform === platform) {
          routeInbound(this.#deps, { runtime, event, raw });
        }
      });
    }

    return platform;
  }

  /**
   * Starts a channel's adapter. Missing secrets or a failed start leave the
   * channel in error, for the supervisor. Once the channel was stopped, the
   * start reports nothing and leaves nothing running.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {ChannelRuntime['start']} start - This start
   * @returns {Promise<void>}
   */
  async #startPlatform(runtime, start) {
    const { ctx, log } = this.#deps;
    const { secrets, blocked } = await prepareStart(ctx.services, runtime);

    if (start.stopped) {
      return;
    }

    if (blocked) {
      const { status, detail, reason } = blocked;

      await this.#setStatus(runtime, status, detail, reason);

      return;
    }

    const platform = await this.#createPlatform(runtime, secrets);

    if (start.stopped) {
      return;
    }

    runtime.platform = platform;

    const failure = await startAdapter(platform, runtime.id, log);

    if (start.stopped) {
      // An adapter told to stop halfway may have connected all the same.
      await stopAdapter(platform, runtime.id, log);
    } else if (failure === null) {
      await this.#onStatus(runtime, platform.status());
    } else {
      await this.#setStatus(runtime, 'error', failure);
    }
  }

  /**
   * Records a status the hub decided on (stopped, missing secrets), keeping the
   * account and linked device the adapter reported.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {ChannelStatus} status - New status
   * @param {string | null} detail - Why
   * @param {StatusReason | null} [reason] - Why, for programs
   * @returns {Promise<void>}
   */
  #setStatus(runtime, status, detail, reason = null) {
    return this.#onStatus(runtime, {
      status,
      detail,
      reason,
      since: this.#deps.ctx.clock.now(),
      account: runtime.status.account ?? null,
      linked: runtime.status.linked ?? null,
    });
  }

  /**
   * Takes a status: a connection resets the backoff, an error schedules a
   * restart, and a change is logged and written to the event log.
   *
   * @param {ChannelRuntime} runtime - The channel
   * @param {StatusInfo} info - New status
   * @returns {Promise<void>}
   */
  async #onStatus(runtime, info) {
    const { ctx, log } = this.#deps;
    const previous = runtime.status;

    runtime.status = info;

    if (info.status === 'connected') {
      runtime.restarts = 0;
      runtime.restartAt = null;
    } else if (
      info.status === 'error' &&
      runtime.restartAt === null &&
      !runtime.manualDown
    ) {
      runtime.restartAt = ctx.clock.now() + restartDelay(runtime.restarts);
    }

    if (sameStatus(previous, info)) {
      return;
    }

    log.info(
      { channel: runtime.id, status: info.status, detail: info.detail },
      'messaging channel status'
    );
    await ctx.services.eventsLog.append('messaging.status', {
      subject: { kind: 'channel', id: runtime.id },
      data: {
        channelId: runtime.id,
        platform: runtime.config.platform,
        status: info.status,
        detail: info.detail,
        reason: info.reason ?? null,
        linked: info.linked ?? null,
        account: info.account ?? null,
      },
    });
  }
}
