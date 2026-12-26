import { removeChannel } from '#messaging/routes/channel-store.mjs';

import {
  currentTest,
  integration,
  joinDetail,
  notHere,
  stampOf,
  testedStatus,
} from '../shared.mjs';

/** @import { RemoveOptions, TestDeps } from '../types.d.ts' */
/** @import { ChannelConfig } from '#messaging/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   IntegrationAdapter,
 *   IntegrationStatus,
 *   LastTest,
 *   ListContext,
 * } from '../types.d.ts'
 */

/**
 * A channel's state as the leader reports it, in the shape the dashboard's
 * channel actions read: `reason` is `pairing` while a pairing window is open,
 * `logged_out` once WhatsApp dropped the link, `credentials` for a refused
 * token.
 *
 * @typedef {{ state: string | null, detail: string | null, reason: string | null }} Report
 */

/**
 * What the leader last reported of a channel: the leader alone connects
 * channels, and reports each change as a `messaging.status` event.
 *
 * @param {Services} services - The events log
 * @param {string} id - The channel
 * @returns {Promise<Report & { at: number | null }>} The state, its detail,
 * its reason and when it was reported
 */
const reported = async (services, id) => {
  const event = await services.eventsLog.latest('messaging.status', {
    subjectId: id,
  });
  const data = event?.data ?? {};

  return {
    state: typeof data.status === 'string' ? data.status : null,
    detail: typeof data.detail === 'string' ? data.detail : null,
    reason: typeof data.reason === 'string' ? data.reason : null,
    at: event?.at ?? null,
  };
};

/**
 * Whether a channel works: the leader's report, else the last test. A phone
 * not linked yet, linked again after a logout, or in the middle of pairing,
 * and a group not picked yet are steps left to do, not errors.
 *
 * @param {Pick<ChannelConfig, 'enabled' | 'group'>} channel - The channel
 * @param {Report} report - What the leader reported
 * @param {LastTest | undefined} last - Its last test
 * @returns {{ status: IntegrationStatus, detail: string | null }} The status
 */
export const channelStatus = (channel, report, last) => {
  if (!channel.enabled) {
    return { status: 'disabled', detail: null };
  }

  // A pairing window opens a socket for each QR code, so the channel
  // connects again in between: it still pairs.
  if (
    report.state === 'needs_pairing' ||
    (report.state === 'connecting' && report.reason === 'pairing')
  ) {
    return { status: 'needs_pairing', detail: report.detail };
  }

  if (report.state === 'error') {
    return { status: 'failing', detail: report.detail ?? report.state };
  }

  if (report.state === 'connected') {
    return { status: channel.group ? 'ok' : 'needs_setup', detail: null };
  }

  return testedStatus(last) ?? { status: 'untested', detail: report.state };
};

/**
 * Lists the chat channels.
 *
 * @param {Services} services - Settings and the events log
 * @param {ListContext} context - The last tests
 * @returns {ReturnType<IntegrationAdapter['list']>} The integrations
 */
const list = async (services, { tests }) => {
  const messaging = await services.settings.get('messaging');
  const found = [];

  for (const channel of /** @type {ChannelConfig[]} */ (messaging.channels)) {
    // Channel ids are chosen by people and come back; the settings hold
    // only secret refs, which a channel made again gets new ones of.
    const stamp = stampOf(channel);
    const last = currentTest(tests, `chat:${channel.id}`, stamp);
    const report = await reported(services, channel.id);
    const { status, detail } = channelStatus(channel, report, last);

    found.push(
      integration({
        group: 'chat',
        ref: channel.id,
        kind: channel.platform,
        name: channel.label || channel.id,
        status,
        detail: joinDetail([
          // The settings hold the platform's id, which tells nobody the group.
          channel.group ? null : 'no group yet',
          detail,
        ]),
        checkedAt: last?.at ?? report.at,
        stamp,
      })
    );
  }

  return found;
};

/** @type {IntegrationAdapter} */
export const chatIntegrations = {
  group: 'chat',
  removeAction: 'messaging.channel.delete',
  list,

  /**
   * Sends a test message to the channel's group, as `messaging test` does.
   * Only the leader holds the connections.
   *
   * @param {TestDeps} deps - The hub
   * @param {string} ref - The channel id
   * @returns {ReturnType<IntegrationAdapter['test']>} The outcome
   */
  async test(deps, ref) {
    const hub = deps.hub();

    if (!hub) {
      throw notHere(
        'messaging runs on the cluster leader; test the channel from that node'
      );
    }

    await hub.test(ref);

    return { ok: true, detail: 'a test message went to its group' };
  },

  /**
   * Nothing depends on a channel.
   *
   * @returns {Promise<void>}
   */
  async detach() {},

  /**
   * Removes a channel and the data its adapter kept.
   *
   * @param {Services} services - The settings and kv
   * @param {string} ref - The channel id
   * @param {RemoveOptions} options - Who removes it
   * @returns {Promise<void>}
   */
  async remove(services, ref, options) {
    await removeChannel({ services }, ref, options.by);
  },
};
