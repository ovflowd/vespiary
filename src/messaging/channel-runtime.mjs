import { withTimeout } from '#core/schedule.mjs';
import { readyForUse } from '#services/terms.mjs';

import {
  PLATFORM_STOP_MS,
  RESTART_BASE_MS,
  RESTART_MAX_DOUBLINGS,
  RESTART_MAX_MS,
} from './constants.mjs';
import { PLATFORM_SPECS } from './platforms/index.mjs';
import { runAfter } from './task-runners.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Logger } from 'pino' */
/**
 * @import {
 *   ChannelConfig,
 *   ChannelRuntime,
 *   ChannelStats,
 *   ChannelView,
 *   PairingPlatform,
 *   Platform,
 *   StatusInfo,
 * } from './types.d.ts'
 */

/**
 * Fresh counters for a channel.
 *
 * @returns {ChannelStats} Every counter at zero
 */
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

/**
 * What forces a reconnect when it changes: platform, group, secrets and options
 * (not label or flags).
 *
 * @param {ChannelConfig} channel - Channel settings
 * @returns {string} A comparable fingerprint
 */
export const fingerprintOf = channel =>
  JSON.stringify({
    platform: channel.platform,
    group: channel.group,
    secrets: channel.secrets,
    options: channel.options,
  });

/**
 * A channel's live status: the adapter's own while it runs, the last recorded
 * one otherwise.
 *
 * @param {ChannelRuntime} runtime - The channel
 * @returns {StatusInfo} Its status
 */
export const statusOf = runtime =>
  runtime.platform ? runtime.platform.status() : runtime.status;

/**
 * Whether a phone is linked to a channel that pairs one: as its adapter says,
 * or else as its status implies (one that needs pairing has none).
 *
 * @param {StatusInfo} info - The channel's status
 * @returns {boolean} True when a phone is linked
 */
export const isLinked = info => info.linked ?? info.status !== 'needs_pairing';

/**
 * Whether an adapter pairs a device: it opens pairing windows, shows their
 * QR code and unlinks.
 *
 * @param {Platform} platform - The adapter
 * @returns {platform is PairingPlatform} True for WhatsApp's, and the memory
 * one
 */
export const canPair = platform =>
  Boolean(platform.pairing && platform.pairingState && platform.logout);

/**
 * Creates the runtime record of a channel that is not started yet. One an admin
 * disconnected stays so when its settings change.
 *
 * @param {ChannelConfig} config - Channel settings
 * @param {number} now - Current time
 * @param {ChannelRuntime} [replaced] - The channel under its former settings
 * @returns {ChannelRuntime} The stopped runtime
 */
export const createRuntime = (config, now, replaced) => ({
  id: config.id,
  config,
  platform: null,
  start: { over: Promise.resolve(), stopped: false },
  fingerprint: fingerprintOf(config),
  status: replaced?.manualDown
    ? replaced.status
    : { status: 'stopped', detail: null, since: now, account: null },
  stats: emptyStats(),
  manualDown: replaced?.manualDown ?? false,
  chain: Promise.resolve(),
  forwards: Promise.resolve(),
  links: Promise.resolve(),
  restarts: 0,
  restartAt: null,
});

/**
 * How long the supervisor waits before restarting a channel in error: 30 s,
 * then twice as long each time, up to 15 min.
 *
 * @param {number} restarts - Restarts since the channel last connected
 * @returns {number} Delay in milliseconds
 */
export const restartDelay = restarts =>
  Math.min(
    RESTART_MAX_MS,
    RESTART_BASE_MS * 2 ** Math.min(restarts, RESTART_MAX_DOUBLINGS)
  );

/**
 * Starts an adapter.
 *
 * @param {Platform} platform - The adapter
 * @param {string} channel - Its channel's id
 * @param {Logger} log - Hears of a failed start
 * @returns {Promise<string | null>} Why it failed, if it did
 */
export const startAdapter = async (platform, channel, log) => {
  try {
    await platform.start();

    return null;
  } catch (error) {
    log.error({ err: error, channel }, 'messaging channel failed to start');

    return String(/** @type {Error} */ (error)?.message ?? error);
  }
};

/**
 * Stops an adapter, waiting only so long. A failure is only logged.
 *
 * @param {Platform} platform - The adapter
 * @param {string} channel - Its channel's id
 * @param {Logger} log - Hears of a stop that failed
 * @returns {Promise<void>}
 */
export const stopAdapter = async (platform, channel, log) => {
  try {
    await withTimeout(platform.stop(), PLATFORM_STOP_MS);
  } catch (error) {
    log.warn({ err: error, channel }, 'messaging channel did not stop cleanly');
  }
};

/**
 * Queues a task on one of a channel's ordered lanes (`chain` for inbound
 * events, `forwards` for the orchestrator, `links` for account verification).
 *
 * @param {ChannelRuntime} runtime - The channel
 * @param {'chain' | 'forwards' | 'links'} lane - Which lane
 * @param {() => Promise<void>} task - The task
 * @param {(error: unknown) => void} onError - Receives the task's failure
 * @returns {void}
 */
export const queueOn = (runtime, lane, task, onError) => {
  runtime[lane] = runAfter(runtime[lane], task, onError);
};

/**
 * The live part of a channel's view; a channel that is not running has none.
 *
 * @param {ChannelRuntime | undefined} runtime - The channel's runtime, if
 * running
 * @returns
 * {Omit<ChannelView, keyof ChannelConfig | 'status'> & { state: string | null }}
 * Status details and counters
 */
const liveFields = runtime => {
  if (!runtime) {
    return {
      state: null,
      detail: null,
      reason: null,
      linked: null,
      account: null,
      since: null,
      manualDown: false,
      capabilities: null,
      stats: emptyStats(),
    };
  }

  const status = statusOf(runtime);

  return {
    state: status.status,
    detail: status.detail ?? null,
    reason: status.reason ?? null,
    linked: status.linked ?? null,
    account: status.account ?? null,
    since: status.since ?? null,
    manualDown: runtime.manualDown,
    capabilities: runtime.platform?.capabilities ?? null,
    stats: runtime.stats,
  };
};

/**
 * The configured part of a channel's view, always from the settings just read:
 * the hub reloads them on its own schedule, so its copy can lag a moment behind
 * an update.
 *
 * @param {ChannelConfig} config - Channel settings
 * @returns
 * {Pick<ChannelView, 'id' | 'platform' | 'label' | 'enabled' | 'group' | 'groupMessages' | 'progress' | 'commands' | 'dm'>}
 * The configured fields
 */
export const configView = config => ({
  id: config.id,
  platform: config.platform,
  label: config.label,
  enabled: config.enabled,
  group: config.group,
  groupMessages: config.groupMessages,
  progress: config.progress,
  commands: config.commands,
  dm: config.dm,
});

/**
 * A configured channel (enabled or not) with its live status.
 *
 * @param {ChannelConfig} config - Channel settings
 * @param {ChannelRuntime | undefined} runtime - Its runtime, if running
 * @returns {ChannelView} The view
 */
export const channelView = (config, runtime) => {
  const { state, ...live } = liveFields(runtime);

  return {
    ...configView(config),
    status: config.enabled ? (state ?? 'stopped') : 'disabled',
    ...live,
  };
};

/**
 * The ids that People has on a platform.
 *
 * @param {Services} services - People
 * @param {ChannelConfig['platform']} platform - The platform
 * @returns {Promise<string[]>} Everybody's ids there
 */
export const identitiesOn = async ({ people }, platform) => {
  const everyone = await people.list();

  return everyone.flatMap(({ identities }) => identities[platform] ?? []);
};

/**
 * Resolves a channel's secret references.
 *
 * @param {Services} services - Secrets
 * @param {ChannelConfig} config - Channel settings
 * @returns {Promise<Record<string, string>>} Plaintext secrets that resolved
 * to a value
 */
const resolveSecrets = async (services, config) => {
  /** @type {Record<string, string>} */
  const secrets = {};

  for (const [key, ref] of Object.entries(config.secrets)) {
    const value = await services.secrets.resolve(ref);

    if (value) {
      secrets[key] = value;
    }
  }

  return secrets;
};

/** Keep the runtime registered while the owner's review holds delivery.
 * @param {Services} services - Receipts
 * @param {ChannelRuntime} runtime - Connecting channel
 * @returns {Promise<boolean>} Whether the channel may deliver messages.
 */
const channelReady = async ({ kv }, runtime) => {
  const { platform, id } = runtime.config;
  runtime.awaitingReview = true;
  const ready = await readyForUse(kv, platform, id);
  if (ready) {
    const receipt = await kv.get('integration.terms', `${platform}:${id}`);
    runtime.reviewHold =
      receipt?.heldAt === undefined
        ? undefined
        : { from: receipt.heldAt, until: receipt.at };
    runtime.awaitingReview = false;
  }
  return ready;
};

/**
 * Looks up what a channel needs to start.
 *
 * @param {Services} services - Receipts and
 * secrets
 * @param {ChannelRuntime} runtime - The channel
 * @returns {Promise<{ secrets: Record<string, string>, blocked: Pick<StatusInfo, 'status' | 'detail' | 'reason'> | null }>}
 * Its resolved secrets, and the status of a channel that cannot start yet
 */
export const prepareStart = async (services, runtime) => {
  const ready = await channelReady(services, runtime);

  if (!ready) {
    return {
      secrets: {},
      blocked: { status: 'stopped', detail: 'Waiting for terms review' },
    };
  }

  const { config } = runtime;
  const secrets = await resolveSecrets(services, config);
  const missing = PLATFORM_SPECS[config.platform].secrets.filter(
    key => !secrets[key]
  );

  return {
    secrets,
    blocked:
      missing.length > 0
        ? {
            status: 'error',
            detail: `missing secrets: ${missing.join(', ')}`,
            reason: 'credentials',
          }
        : null,
  };
};
