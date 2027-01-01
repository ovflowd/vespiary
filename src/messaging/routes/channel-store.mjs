import { assertTokenKeepsChat } from '#access/no-token.mjs';
import { hasErrorCode, notFound } from '#core/errors.mjs';
import { assertReadable } from '#services/settings-guard.mjs';

import { configView } from '../channel-runtime.mjs';
import {
  CHANNEL_KV_PREFIX,
  CHANNEL_UPDATE_RETRIES,
  STATUS_REASONS,
} from '../constants.mjs';
import { channelsWithWeb } from '../web-chat.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { SettingsWriteOptions } from '#services/types.d.ts' */
/**
 * @import {
 *   ChannelConfig,
 *   ChannelView,
 *   MessagingRouteContext,
 *   MessagingSettings,
 *   ReportedChannelView,
 * } from '../types.d.ts'
 */

/**
 * Reads one configured channel.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {string} id - Channel id
 * @returns {Promise<ChannelConfig>} Its settings
 * @throws {VespiaryError} E_NOT_FOUND when there is no such channel
 */
export const findChannel = async ({ services }, id) => {
  const messaging = await services.settings.get('messaging');
  const config = channelsWithWeb(messaging).find(channel => channel.id === id);

  if (!config) {
    throw notFound(`messaging channel ${id} not found`);
  }

  return config;
};

/**
 * Refuses a token that would take a channel away (`assertTokenKeepsChat`).
 * One that is not there answers as it does anybody.
 *
 * @param {Pick<MessagingRouteContext, 'services'>} ctx - The services
 * @param {Auth | null | undefined} auth - The caller
 * @param {string} id - Channel id
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN` for a token
 */
export const keepFromTokens = async ({ services }, auth, id) => {
  const messaging = await services.settings.get('messaging');

  if (channelsWithWeb(messaging).some(channel => channel.id === id)) {
    assertTokenKeepsChat(auth);
  }
};

/**
 * Read-modify-write of `messaging.channels` with optimistic concurrency: a
 * concurrent update is retried a few times.
 *
 * @param {Pick<MessagingRouteContext, 'services'>} ctx - The services
 * @param {(channels: ChannelConfig[]) => ChannelConfig[]} change - Turns a copy
 * of the channels into the new list
 * @param {string} by - Who changes them
 * @param {SettingsWriteOptions['check']} [check] - What must hold of the change,
 * checked inside the write
 * @returns {Promise<ChannelConfig[]>} The channels as saved
 */
export const updateChannels = async ({ services }, change, by, check) => {
  for (let attempt = 1; ; attempt++) {
    const entry = await services.settings.entry('messaging');
    assertReadable(entry);
    const current = /** @type {MessagingSettings} */ (entry.value);
    const channels = change(structuredClone(current.channels));

    try {
      const updated = await services.settings.update(
        'messaging',
        { channels },
        { by, expectedVersion: entry.version, check }
      );

      return /** @type {MessagingSettings} */ (updated.value).channels;
    } catch (error) {
      if (
        attempt >= CHANNEL_UPDATE_RETRIES ||
        !hasErrorCode(error, 'E_CONFLICT')
      ) {
        throw error;
      }
    }
  }
};

/**
 * Removes a channel from the settings, and the data its adapter kept. The
 * Integrations page removes channels through here too.
 *
 * @param {Pick<MessagingRouteContext, 'services'>} ctx - The services
 * @param {string} id - Channel id
 * @param {string} by - Who removes it
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_NOT_FOUND when there is no such channel
 */
export const removeChannel = async (ctx, id, by) => {
  await updateChannels(
    ctx,
    list => {
      if (!list.some(channel => channel.id === id)) {
        throw notFound(`messaging channel ${id} not found`);
      }

      return list.filter(channel => channel.id !== id);
    },
    by
  );
  await ctx.services.kv.clear(`${CHANNEL_KV_PREFIX}${id}`);
};

/**
 * The status fields of the leader's last report, each kept only when it has
 * the shape the API gives it.
 *
 * @param {Record<string, unknown> | undefined} data - The event's data
 * @returns {Pick<ChannelView, 'detail' | 'reason' | 'linked' | 'account'>}
 * The fields, null when missing
 */
const reportedStatus = data => ({
  detail: typeof data?.detail === 'string' ? data.detail : null,
  reason: STATUS_REASONS.find(reason => reason === data?.reason) ?? null,
  linked: typeof data?.linked === 'boolean' ? data.linked : null,
  account: typeof data?.account === 'string' ? data.account : null,
});

/**
 * A channel's status as last reported by the leader (from the events table),
 * for nodes that are not the leader.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {ChannelConfig} config - Channel settings
 * @returns {Promise<ReportedChannelView>} The view
 */
const reportedView = async ({ services }, config) => {
  const event = await services.eventsLog.latest('messaging.status', {
    subjectId: config.id,
  });
  const data = event?.data;

  return {
    ...configView(config),
    status: config.enabled ? String(data?.status ?? 'stopped') : 'disabled',
    ...reportedStatus(data),
    since: event?.at ?? null,
    manualDown: false,
    capabilities: null,
    stats: null,
    reportedBy: event?.nodeId ?? null,
  };
};

/**
 * Describes a channel: live from the hub when this node runs it, else from the
 * leader's last report.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {ChannelConfig} config - Channel settings, just read
 * @returns {Promise<ChannelView | ReportedChannelView>} The view
 */
export const describeChannel = async (ctx, config) => {
  const hub = ctx.currentHub();

  if (hub?.runtime(config.id)) {
    const live = hub.describe(config.id);

    return {
      ...live,
      ...configView(config),
      status: config.enabled ? live.status : 'disabled',
    };
  }

  if (hub && !config.enabled) {
    return {
      ...configView(config),
      status: 'disabled',
      detail: null,
      reason: null,
      linked: null,
      account: null,
      since: null,
      manualDown: false,
      capabilities: null,
      stats: null,
    };
  }

  return reportedView(ctx, config);
};
