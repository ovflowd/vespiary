import { conflict, invalid, isVespiaryError, notFound, unavailable } from "../core/errors.js";
import { every } from "../core/schedule.js";
import { parseInput } from "../services/shared.js";
import { briefDue, BRIEF_NAMESPACE, buildBrief } from "./brief.js";
import { formatMessage } from "./format.js";
import { createNotifyIntake } from "./intake.js";
import { createNotifier } from "./notifier.js";
import { internalNotifySchema, OUTBOX_NAMESPACE, enqueueInternal } from "./outbox.js";
import { loadPlatformFactory, PLATFORM_SPECS } from "./platforms/index.js";
import { APPROVAL_MESSAGES_NAMESPACE, createProgressReporter } from "./progress.js";
import { createRateLimiter } from "./ratelimit.js";
import { createReplyRelay } from "./replies.js";
import { createRouter, REQUEST_MESSAGE_NAMESPACE } from "./router.js";
import { createTranscriber } from "./voice.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { ChannelConfig, MessagingSettings, Platform, PlatformFactory, PlatformMessage, PlatformName, ScopedKv,
 *   StatusInfo } from './model.js' */
/** @import { OutboundMessage, OutboxEntry } from './outbox.js' */
/** @import { Transcriber } from './voice.js' */
/** @import { z } from 'zod' */

/**
 * @type {Readonly<{ outboxMs: number, repliesMs: number, briefMs: number, batchMs: number, superviseMs: number,
 *   pruneMs: number }>}
 */
export const DEFAULT_INTERVALS = Object.freeze({
  outboxMs: 2000,
  repliesMs: 5000,
  briefMs: 30_000,
  batchMs: 5000,
  superviseMs: 15_000,
  pruneMs: 6 * 3_600_000,
});
/** Which chat message started a request (replies thread under it): kept this long after it was written. */
const MESSAGE_MAP_TTL_MS = 30 * 24 * 3_600_000;
const OUTBOX_TTL_MS = 24 * 3_600_000;
const OUTBOX_RETRY_MS = 60_000;
const PLATFORM_STOP_MS = 8000;
/** A channel in error is restarted after 30 s, then twice as long each time, up to 15 min. */
const RESTART_BASE_MS = 30_000;
const RESTART_MAX_MS = 15 * 60_000;
const TEST_TEXT = "Messages from Vespiary arrive here: progress, questions, approvals and the daily brief.";

/**
 * @typedef {object} ChannelStats
 * @property {number} received
 * @property {number} droppedUnknown
 * @property {number} requests
 * @property {number} commands
 * @property {number} approvals
 * @property {number} links
 * @property {number} sent
 * @property {number} failed
 */

/**
 * @typedef {object} ChannelRuntime
 * @property {string} id
 * @property {ChannelConfig} config
 * @property {Platform | null} platform
 * @property {string} fingerprint    what forces a reconnect when it changes
 * @property {StatusInfo} status
 * @property {ChannelStats} stats
 * @property {boolean} manualDown    disconnected by an admin until `connect` (or a restart)
 * @property {Promise<void>} chain   inbound events of one channel are handled in order
 * @property {Promise<void>} forwards  messages for the orchestrator (downloads, transcription), in order too but off
 *   `chain`, so an approval answer never waits behind a voice note
 * @property {number} restarts       restarts since the channel last connected
 * @property {number | null} restartAt  when the supervisor restarts a channel in error
 */

/**
 * @typedef {object} HubOptions
 * @property {Partial<Record<PlatformName, PlatformFactory>>} [factories]  override adapters (tests: memory fakes)
 * @property {Partial<Record<PlatformName, unknown>>} [libs]              library surfaces handed to the adapters
 * @property {Partial<typeof DEFAULT_INTERVALS>} [intervals]
 * @property {Transcriber} [transcriber]
 */

/** @returns {ChannelStats} */
const emptyStats = () => ({
  received: 0,
  droppedUnknown: 0,
  requests: 0,
  commands: 0,
  approvals: 0,
  links: 0,
  sent: 0,
  failed: 0,
});

/** @param {ChannelConfig} channel */
const fingerprintOf = (channel) =>
  JSON.stringify({
    platform: channel.platform,
    group: channel.group,
    secrets: channel.secrets,
    options: channel.options,
  });

/** @param {ChannelRuntime} runtime */
const statusOf = (runtime) => (runtime.platform ? runtime.platform.status() : runtime.status);

/**
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
const withTimeout = async (promise, ms) => {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The leader's messaging runtime: one connection per enabled channel, inbound routing, the outbox, reply relay,
 * progress reporting and the daily brief.
 * @param {ModuleContext} ctx
 * @param {HubOptions} [options]
 */
export function createHub(ctx, options = {}) {
  const { services, events, paths, clock } = ctx;
  const log = ctx.log.child({ component: "messaging" });
  const intervals = { ...DEFAULT_INTERVALS, ...options.intervals };
  const limiter = createRateLimiter(clock);
  /** @type {Map<string, ChannelRuntime>} */
  const runtimes = new Map();
  /** @type {MessagingSettings} */
  let messaging = services.settings.defaults().messaging;
  /** @type {import('../config/settings.js').Settings['instance']} */
  let instance = services.settings.defaults().instance;
  /** @type {(() => void)[]} */
  const unsubscribe = [];
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  let reconcileChain = Promise.resolve();
  let running = false;

  const transcriber =
    options.transcriber ??
    createTranscriber({
      settings: async () => messaging.voice,
      resolveSecret: (ref) => services.secrets.resolve(ref),
    });

  /**
   * @param {string} channelId
   * @returns {ScopedKv}
   */
  const scopedKv = (channelId) => {
    const namespace = `messaging:${channelId}`;
    return {
      get: (key) => services.kv.get(namespace, key),
      set: (key, value) => services.kv.set(namespace, key, value, { encrypt: true }),
      delete: (key) => services.kv.delete(namespace, key),
      keys: () => services.kv.keys(namespace),
      clear: () => services.kv.clear(namespace),
    };
  };

  /**
   * @param {ChannelRuntime} runtime
   * @param {StatusInfo} info
   */
  const onStatus = async (runtime, info) => {
    const previous = runtime.status;
    runtime.status = info;
    if (info.status === "connected") {
      runtime.restarts = 0;
      runtime.restartAt = null;
    } else if (info.status === "error" && runtime.restartAt === null && !runtime.manualDown) {
      runtime.restartAt = clock.now() + Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.min(runtime.restarts, 5));
    }
    if (previous.status === info.status && previous.detail === info.detail) return;
    log.info({ channel: runtime.id, status: info.status, detail: info.detail }, "messaging channel status");
    await services.eventsLog.append("messaging.status", {
      subject: { kind: "channel", id: runtime.id },
      data: {
        channelId: runtime.id,
        platform: runtime.config.platform,
        status: info.status,
        detail: info.detail,
        account: info.account ?? null,
      },
    });
  };

  /**
   * @param {ChannelRuntime} runtime
   * @param {import('./model.js').ChannelStatus} status
   * @param {string | null} detail
   */
  const setStatus = (runtime, status, detail) =>
    onStatus(runtime, { status, detail, since: clock.now(), account: runtime.status.account ?? null });

  /** Leader-only side effects (sending, typing requests in) check this first: a deposed leader must not act twice. */
  const leading = async () => {
    if (!running) return false;
    return ctx.verifyLeader();
  };

  /**
   * @param {ChannelRuntime} runtime
   * @param {'chain' | 'forwards'} lane
   * @param {() => Promise<void>} fn
   */
  const inOrder = (runtime, lane, fn) => {
    runtime[lane] = runtime[lane]
      .then(fn)
      .catch((error) => log.error({ err: error, channel: runtime.id }, "inbound message handling failed"));
  };

  /**
   * @param {ChannelRuntime} runtime
   * @param {(runtime: ChannelRuntime, raw: unknown) => Promise<(() => Promise<void>) | void>} handler
   * @param {unknown} raw
   */
  const inbound = (runtime, handler, raw) =>
    inOrder(runtime, "chain", async () => {
      const lead = await leading();
      if (!lead) return;
      const forward = await handler(runtime, raw);
      if (forward) inOrder(runtime, "forwards", forward);
    });

  /** @param {ChannelRuntime} runtime */
  const startPlatform = async (runtime) => {
    const { config } = runtime;
    const spec = PLATFORM_SPECS[config.platform];
    /** @type {Record<string, string>} */
    const secrets = {};
    for (const [key, ref] of Object.entries(config.secrets)) {
      const value = await services.secrets.resolve(ref);
      if (value) secrets[key] = value;
    }
    const missing = spec.secrets.filter((key) => !secrets[key]);
    if (missing.length > 0) {
      await setStatus(runtime, "error", `missing secrets: ${missing.join(", ")}`);
      return;
    }
    let factory = options.factories?.[config.platform];
    if (!factory) factory = await loadPlatformFactory(config.platform);
    const platform = factory({
      channel: config,
      secrets,
      kv: scopedKv(config.id),
      log: log.child({ channel: config.id, platform: config.platform }),
      paths,
      lib: options.libs?.[config.platform],
    });
    platform.on("status", (info) => {
      if (runtime.platform !== platform) return;
      onStatus(runtime, info).catch((error) => log.warn({ err: error }, "status event not recorded"));
    });
    platform.on("message", (raw) => {
      if (runtime.platform === platform) inbound(runtime, router.handleMessage, raw);
    });
    platform.on("reaction", (raw) => {
      if (runtime.platform === platform) inbound(runtime, router.handleReaction, raw);
    });
    runtime.platform = platform;
    try {
      await platform.start();
    } catch (error) {
      log.error({ err: error, channel: config.id }, "messaging channel failed to start");
      await setStatus(runtime, "error", String(/** @type {Error} */ (error)?.message ?? error));
      return;
    }
    await onStatus(runtime, platform.status());
  };

  /** @param {ChannelRuntime} runtime */
  const stopPlatform = async (runtime) => {
    const platform = runtime.platform;
    runtime.platform = null;
    if (platform) {
      try {
        await withTimeout(platform.stop(), PLATFORM_STOP_MS);
      } catch (error) {
        log.warn({ err: error, channel: runtime.id }, "messaging channel did not stop cleanly");
      }
    }
    await setStatus(runtime, "stopped", runtime.manualDown ? "disconnected by an admin" : null);
  };

  const loadSettings = async () => {
    messaging = await services.settings.get("messaging");
    instance = await services.settings.get("instance");
  };

  const reconcileNow = async () => {
    if (!running) return;
    await loadSettings();
    const wanted = new Map(messaging.channels.filter((channel) => channel.enabled).map((c) => [c.id, c]));
    for (const runtime of runtimes.values()) {
      const next = wanted.get(runtime.id);
      if (next && fingerprintOf(next) === runtime.fingerprint) {
        runtime.config = next;
        continue;
      }
      await stopPlatform(runtime);
      runtimes.delete(runtime.id);
    }
    for (const config of wanted.values()) {
      if (runtimes.has(config.id)) continue;
      /** @type {ChannelRuntime} */
      const runtime = {
        id: config.id,
        config,
        platform: null,
        fingerprint: fingerprintOf(config),
        status: { status: "stopped", detail: null, since: clock.now(), account: null },
        stats: emptyStats(),
        manualDown: false,
        chain: Promise.resolve(),
        forwards: Promise.resolve(),
        restarts: 0,
        restartAt: null,
      };
      runtimes.set(config.id, runtime);
      void startPlatform(runtime).catch((error) =>
        log.error({ err: error, channel: config.id }, "channel start failed"),
      );
    }
  };

  /**
   * Channel starts and stops run one at a time: settings changes, `connect` and the supervisor all go through here.
   * @param {() => Promise<void>} fn
   * @param {string} failure
   */
  const serialized = (fn, failure) => {
    reconcileChain = reconcileChain.then(fn).catch((error) => log.error({ err: error }, failure));
    return reconcileChain;
  };

  /** Brings the running channels in line with the settings. */
  const reconcile = () => serialized(reconcileNow, "reconcile failed");

  /** @param {ChannelRuntime} runtime */
  const restart = async (runtime) => {
    if (runtimes.get(runtime.id) !== runtime) return;
    runtime.restartAt = null;
    await stopPlatform(runtime);
    await startPlatform(runtime);
  };

  /** Restarts channels whose adapter gave up (a network blip at boot, a dead poller), with backoff. */
  const supervise = () =>
    serialized(async () => {
      for (const runtime of runtimes.values()) {
        if (!running || runtime.manualDown || runtime.restartAt === null || runtime.restartAt > clock.now()) continue;
        if (statusOf(runtime).status !== "error") {
          runtime.restartAt = null;
          continue;
        }
        runtime.restarts += 1;
        log.info({ channel: runtime.id, attempt: runtime.restarts }, "restarting messaging channel after an error");
        await restart(runtime);
      }
    }, "channel supervision failed");

  /**
   * @param {string} id
   * @returns {ChannelRuntime}
   */
  const requireRuntime = (id) => {
    const runtime = runtimes.get(id);
    if (runtime) return runtime;
    const config = messaging.channels.find((channel) => channel.id === id);
    if (!config) throw notFound(`messaging channel ${id} not found`);
    throw conflict(`messaging channel ${id} is disabled`);
  };

  /** @param {string} id */
  const requirePlatform = (id) => {
    const runtime = requireRuntime(id);
    if (!runtime.platform) {
      throw unavailable(`messaging channel ${id} is not running (${runtime.status.detail ?? runtime.status.status})`);
    }
    return { runtime, platform: runtime.platform };
  };

  /**
   * For calls that need the platform's API: an adapter in error or still connecting answers them with nothing useful,
   * so its status is the answer instead.
   * @param {string} id
   */
  const requireConnected = (id) => {
    const found = requirePlatform(id);
    const { status, detail } = statusOf(found.runtime);
    if (status !== "connected") throw unavailable(`messaging channel ${id} is ${status}${detail ? `: ${detail}` : ""}`);
    return found;
  };

  const drainOnce = async () => {
    const keys = await services.kv.keys(OUTBOX_NAMESPACE);
    for (const key of keys) {
      const lead = await leading();
      if (!lead) return;
      /** @type {OutboxEntry | undefined} */
      const entry = await services.kv.get(OUTBOX_NAMESPACE, key);
      if (!entry) continue;
      const now = clock.now();
      if (now - entry.createdAt > OUTBOX_TTL_MS) {
        log.warn({ kind: entry.message.kind, attempts: entry.attempts }, "undeliverable message dropped after 24 h");
        await services.kv.delete(OUTBOX_NAMESPACE, key);
        continue;
      }
      if (entry.retryAt > now) continue;
      if (entry.message.kind === "approval" && entry.message.ref) {
        const open = await approvalIsOpen(entry.message.ref);
        if (!open) {
          await services.kv.delete(OUTBOX_NAMESPACE, key);
          continue;
        }
      }
      const done = new Set(entry.done);
      const result = await notifier.deliver(entry.message, done);
      if (!result.pending) {
        await services.kv.delete(OUTBOX_NAMESPACE, key);
        continue;
      }
      await services.kv.set(
        OUTBOX_NAMESPACE,
        key,
        {
          ...entry,
          done: [...done],
          attempts: entry.attempts + 1,
          retryAt: result.retryAt ?? now + OUTBOX_RETRY_MS,
        },
        { encrypt: true },
      );
    }
  };

  /** @type {Promise<void> | null} */
  let drainInFlight = null;
  /** Concurrent callers share the running pass, so an entry is never delivered twice at once. */
  const drainOutbox = () => {
    drainInFlight ??= drainOnce().finally(() => {
      drainInFlight = null;
    });
    return drainInFlight;
  };

  /** @param {string} ref */
  const approvalIsOpen = async (ref) => {
    try {
      const approval = await services.approvals.get(ref);
      return approval.state === "pending" && approval.expiresAt > clock.now();
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return false;
      throw error;
    }
  };

  const briefTick = async () => {
    const stored = await services.kv.get(BRIEF_NAMESPACE, "lastDate");
    const now = clock.now();
    const decision = briefDue({
      now,
      timezone: instance.timezone,
      dailyBrief: messaging.progress.dailyBrief,
      lastDate: typeof stored === "string" ? stored : null,
    });
    if (!decision.due) {
      if (decision.skip) await services.kv.set(BRIEF_NAMESPACE, "lastDate", decision.date);
      return false;
    }
    await services.kv.set(BRIEF_NAMESPACE, "lastDate", decision.date);
    const text = await buildBrief(services, { now, timezone: instance.timezone });
    await enqueueInternal(services, { kind: "brief", text }, now);
    return true;
  };

  /**
   * @param {string} name
   * @param {() => Promise<unknown>} fn
   * @param {number} ms
   */
  const periodic = (name, fn, ms) => {
    timers.push(every(ms, fn, (error) => log.warn({ err: error }, `messaging ${name} failed`)));
  };

  const pruneMessageMaps = async () => {
    const before = clock.now() - MESSAGE_MAP_TTL_MS;
    for (const namespace of [REQUEST_MESSAGE_NAMESPACE, APPROVAL_MESSAGES_NAMESPACE]) {
      await services.kv.prune(namespace, before);
    }
  };

  const hub = {
    limiter,

    messagingSettings: () => messaging,

    /** @returns {ChannelRuntime[]} */
    runtimes: () => [...runtimes.values()],

    /** @param {string} id */
    runtime: (id) => runtimes.get(id) ?? null,

    leading,

    /**
     * @param {ChannelRuntime} runtime
     * @param {{ kind: string, text: string, ref?: string | null, title?: string | null, header?: boolean }} message
     */
    format(runtime, message) {
      const issueBase =
        typeof runtime.config.options.issueBase === "string" ? runtime.config.options.issueBase : instance.issueBase;
      return formatMessage(runtime.config.platform, {
        kind: message.kind,
        text: message.text,
        ref: message.ref ?? null,
        title: message.title ?? null,
        header: message.header,
        at: clock.now(),
        timezone: instance.timezone,
        issueBase,
      });
    },

    /**
     * Answers in the chat the message came from: privately for a DM, quoting it in the group.
     * @param {ChannelRuntime} runtime
     * @param {PlatformMessage} message
     * @param {string} text
     * @param {{ kind?: string, header?: boolean }} [opts]
     */
    async reply(runtime, message, text, opts = {}) {
      if (!runtime.platform) return false;
      const lead = await leading();
      if (!lead) return false;
      const body = hub.format(runtime, { kind: opts.kind ?? "info", text, header: opts.header ?? false });
      try {
        if (message.chatKind === "dm") {
          await runtime.platform.sendDm({ to: message.sender.platformId, chatId: message.chatId, text: body });
        } else {
          await runtime.platform.sendGroup({ text: body, replyTo: message.messageId });
        }
        runtime.stats.sent += 1;
        return true;
      } catch (error) {
        runtime.stats.failed += 1;
        log.warn({ err: error, channel: runtime.id }, "chat reply failed");
        return false;
      }
    },

    /**
     * @param {ChannelRuntime} runtime
     * @param {{ chatId: string, messageId: string }} message
     * @param {string} emoji
     */
    async react(runtime, message, emoji) {
      if (!runtime.platform?.capabilities.reactions) return false;
      try {
        return await runtime.platform.react({ chatId: message.chatId, messageId: message.messageId, emoji });
      } catch (error) {
        log.debug({ err: error, channel: runtime.id }, "reaction failed");
        return false;
      }
    },

    /**
     * Remembers which chat message announced an approval, so quotes and reactions on it can answer it.
     * @param {ChannelRuntime} runtime
     * @param {OutboundMessage} message
     * @param {string} messageId
     * @param {{ dm?: boolean }} [opts]
     */
    async recordSent(runtime, message, messageId, opts = {}) {
      if (message.kind !== "approval" || !message.ref || !messageId) return;
      const approval = await services.approvals.get(message.ref);
      await services.approvals.addMessage(approval.id, runtime.id, messageId);
      if (opts.dm) return;
      const existing = await services.kv.get(APPROVAL_MESSAGES_NAMESPACE, approval.id);
      await services.kv.set(APPROVAL_MESSAGES_NAMESPACE, approval.id, { ...existing, [runtime.id]: messageId });
    },

    /**
     * Delivers at once, without the outbox (progress batches, acknowledgements).
     * @param {z.input<typeof internalNotifySchema>} input
     */
    async notifyNow(input) {
      const message = parseInput(internalNotifySchema, input, "notification");
      const lead = await leading();
      if (!lead) return { pending: false, retryAt: null, sent: 0 };
      return notifier.deliver(message, new Set());
    },

    drainOutbox,

    sweepReplies: () => relay.sweep(),

    sendBrief: () => briefTick(),

    reconcile,

    supervise,

    /** The router, exposed for tests that feed platform events directly. */
    get router() {
      return router;
    },

    get progress() {
      return progress;
    },

    get intake() {
      return intake;
    },

    async start() {
      running = true;
      await loadSettings();
      unsubscribe.push(
        events.on("settings.changed", (event) => {
          const section = event.data.section;
          if (section !== "messaging" && section !== "instance") return;
          void reconcile();
        }),
        events.on("request.replied", () => {
          relay.sweep().catch((error) => log.warn({ err: error }, "reply relay failed"));
        }),
      );
      progress.start();
      await intake.start();
      periodic("outbox", drainOutbox, intervals.outboxMs);
      periodic("reply relay", () => relay.sweep(), intervals.repliesMs);
      periodic("daily brief", () => briefTick(), intervals.briefMs);
      periodic("channel supervision", supervise, intervals.superviseMs);
      periodic("message map pruning", pruneMessageMaps, intervals.pruneMs);
      await reconcile();
    },

    async stop() {
      running = false;
      for (const off of unsubscribe.splice(0)) off();
      for (const timer of timers.splice(0)) clearInterval(timer);
      await progress.stop();
      await intake.stop();
      await reconcileChain;
      await Promise.all(
        [...runtimes.values()].map(async (runtime) => {
          await stopPlatform(runtime);
          await withTimeout(Promise.all([runtime.chain, runtime.forwards]), PLATFORM_STOP_MS);
        }),
      );
      runtimes.clear();
    },

    /** Every configured channel (enabled or not) with its live status. */
    list() {
      return messaging.channels.map((config) => hub.describe(config.id));
    },

    /** @param {string} id */
    describe(id) {
      const config = messaging.channels.find((channel) => channel.id === id);
      if (!config) throw notFound(`messaging channel ${id} not found`);
      const runtime = runtimes.get(id);
      const status = runtime ? statusOf(runtime) : undefined;
      return {
        id,
        platform: config.platform,
        label: config.label,
        enabled: config.enabled,
        group: config.group,
        progress: config.progress,
        commands: config.commands,
        dm: config.dm,
        status: config.enabled ? (status?.status ?? "stopped") : "disabled",
        detail: status?.detail ?? null,
        account: status?.account ?? null,
        since: status?.since ?? null,
        manualDown: runtime?.manualDown ?? false,
        capabilities: runtime?.platform?.capabilities ?? null,
        stats: runtime?.stats ?? emptyStats(),
      };
    },

    /**
     * @param {string} id
     * @param {string | null} [text]
     */
    async test(id, text) {
      const { runtime, platform } = requireConnected(id);
      if (!runtime.config.group) {
        throw invalid(`channel ${id} has no group yet: list them with \`vespiary messaging groups ${id}\``);
      }
      const body = hub.format(runtime, { kind: "test", text: text ?? TEST_TEXT });
      const sent = await platform.sendGroup({ text: body });
      runtime.stats.sent += 1;
      return { ok: true, messageId: sent.messageId };
    },

    /**
     * @param {string} id
     * @param {{ phone?: string | null }} [opts]
     */
    async pair(id, opts = {}) {
      const { platform } = requirePlatform(id);
      if (!platform.pairing) throw invalid(`${platform.platform} channels connect with their token; no pairing`);
      return platform.pairing(opts);
    },

    /** @param {string} id */
    qr(id) {
      const { platform } = requirePlatform(id);
      if (!platform.pairingState) throw invalid(`${platform.platform} channels have no QR code`);
      return platform.pairingState();
    },

    /** @param {string} id */
    async groups(id) {
      const { platform } = requireConnected(id);
      return platform.listGroups();
    },

    /** @param {string} id */
    async members(id) {
      const { platform } = requireConnected(id);
      return platform.listMembers();
    },

    /**
     * Starts a stopped channel, and restarts one whose adapter gave up (error), at once.
     * @param {string} id
     */
    async connect(id) {
      const runtime = requireRuntime(id);
      runtime.manualDown = false;
      await serialized(async () => {
        const status = statusOf(runtime).status;
        if (!runtime.platform || status === "error" || status === "stopped") await restart(runtime);
      }, "channel connect failed");
      return hub.describe(id);
    },

    /** @param {string} id */
    async disconnect(id) {
      const runtime = requireRuntime(id);
      runtime.manualDown = true;
      await stopPlatform(runtime);
      return hub.describe(id);
    },

    /** @param {string} id */
    async logout(id) {
      const { platform } = requirePlatform(id);
      if (!platform.logout) throw invalid(`${platform.platform} channels have no linked session to log out`);
      await platform.logout();
      return hub.describe(id);
    },
  };

  const notifier = createNotifier({ services, hub, clock, log });
  const relay = createReplyRelay({ services, hub, clock, log });
  const router = createRouter({ services, hub, transcriber, paths, clock, log });
  const intake = createNotifyIntake({ services, events, clock, log, leading });
  const progress = createProgressReporter({ services, hub, events, clock, log, batchMs: intervals.batchMs });

  return hub;
}

/** @typedef {ReturnType<typeof createHub>} Hub */
