import { removeChannel } from '#messaging/routes/channel-store.mjs';

import {
  currentTest,
  integration,
  joinDetail,
  notHere,
  stampOf,
  testedStatus,
} from '../shared.mjs';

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

/** Channel states the leader reports when a channel does not work. */
const FAILING_STATES = new Set(['error', 'needs_pairing']);

/**
 * What the leader last reported of a channel: the leader alone connects
 * channels, and reports each change as a `messaging.status` event.
 *
 * @param {Services} services - The events log
 * @param {string} id - The channel
 * @returns {Promise<{ state: string | null, detail: string | null, at: number | null }>}
 * The state, its detail and when it was reported
 */
const reported = async (services, id) => {
  const event = await services.eventsLog.latest('messaging.status', {
    subjectId: id,
  });
  const data = event?.data ?? {};

  return {
    state: typeof data.status === 'string' ? data.status : null,
    detail: typeof data.detail === 'string' ? data.detail : null,
    at: event?.at ?? null,
  };
};

/**
 * Whether a channel works: the leader's report, else the last test.
 *
 * @param {ChannelConfig} channel - The channel
 * @param {{ state: string | null, detail: string | null }} report - What the
 * leader reported
 * @param {LastTest | undefined} last - Its last test
 * @returns {{ status: IntegrationStatus, detail: string | null }} The status
 */
const channelStatus = (channel, report, last) => {
  if (!channel.enabled) {
    return { status: 'disabled', detail: null };
  }

  if (report.state && FAILING_STATES.has(report.state)) {
    return { status: 'failing', detail: report.detail ?? report.state };
  }

  if (report.state === 'connected') {
    return { status: 'ok', detail: null };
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
          channel.group ? `group ${channel.group}` : 'no group yet',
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
   * @param {import('../types.d.ts').TestDeps} deps - The hub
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
   * @param {import('../types.d.ts').RemoveOptions} options - Who removes it
   * @returns {Promise<void>}
   */
  async remove(services, ref, options) {
    await removeChannel({ services }, ref, options.by);
  },
};
