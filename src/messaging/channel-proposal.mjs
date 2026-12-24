import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { PLATFORMS } from '#config/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { channelAction } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { fromJson, toJson } from '#services/utils.mjs';
import { TERMS } from '#web/lib/terms.mjs';

/** @import { Approval, Services } from '#services/types.d.ts' */
/** @import { ChannelAction, DecisionOrigin } from '#services/decision-types.d.ts' */

export const proposalInput = z.strictObject({
  platform: z
    .enum(PLATFORMS)
    .optional()
    .describe('connect a new channel on this platform'),
  channel: channelAction.shape.channel.describe(
    'or change this one: its id, after `chat:` in list_integrations'
  ),
  ...channelAction.shape.values.shape,
  reason: channelAction.shape.reason.describe('shown to the owner as a quote'),
});

/**
 * What a proposed change replaces, so the person sees both.
 *
 * @param {Pick<Services, 'settings'>} services - The channel settings
 * @param {string} id - The channel
 * @param {ChannelAction['values']} proposed - Its proposed values
 * @returns {Promise<Pick<ChannelAction, 'platform' | 'channel' | 'values' | 'current'>>}
 * The values that differ, new and old
 */
const changeOf = async ({ settings }, id, proposed) => {
  const { channels } = await settings.get('messaging');
  const channel = channels.find(item => item.id === id);
  if (!channel) {
    throw notFound(`messaging channel ${id} not found`);
  }
  const keys = /** @type {(keyof typeof proposed)[]} */ (
    Object.keys(proposed)
  ).filter(key => proposed[key] !== channel[key]);
  if (!keys.length) {
    throw invalid(`messaging channel ${id} already has these values`);
  }
  return {
    platform: channel.platform,
    channel: id,
    values: Object.fromEntries(keys.map(key => [key, proposed[key]])),
    current: Object.fromEntries(keys.map(key => [key, channel[key]])),
  };
};

/**
 * Asks a person to connect or change a chat channel. The agent only fills in
 * the form, and what it wrote stays out of the title and the text, so it
 * cannot mislead about what the button does.
 *
 * @param {Pick<Services, 'approvals' | 'settings'>} services - Decisions and
 * channel settings
 * @param {z.output<typeof proposalInput>} input - The proposed channel
 * @param {Pick<DecisionOrigin, 'by' | 'principal'>} origin - Who proposes it
 * @returns {Promise<Approval>} The decision to wait for
 */
export const proposeChannel = async (services, input, origin) => {
  const { platform, channel, reason, ...values } = input;
  if (Boolean(platform) === Boolean(channel)) {
    throw invalid('Name either platform or channel');
  }
  const draft = await (channel
    ? changeOf(services, channel, values)
    : {
        platform: /** @type {ChannelAction['platform']} */ (platform),
        values,
      });
  const action = {
    type: /** @type {const} */ ('connect_channel'),
    ...draft,
    reason,
  };
  const { name } = TERMS[draft.platform];
  const approval = await services.approvals.createDecision(
    {
      title: channel ? `Change channel ${channel}` : `Connect ${name}`,
      context: channel
        ? 'An agent prepared this change.'
        : 'An agent prepared this connection.',
      options: [
        {
          label: channel ? 'Review change' : 'Connect',
          consequence: channel
            ? 'You check the form and save it.'
            : 'You check the form, enter any credentials and press Connect. Then finish the setup in Integrations.',
          action,
        },
        { label: 'Not now', consequence: 'Nothing changes.' },
      ],
    },
    {
      ...origin,
      key: channel ? `channel:${channel}` : `channel-new:${platform}`,
      proposal: true,
    }
  );
  const [open] = decisionDetail(approval).options;
  // The action as it was stored, so a new decision never looks like an older
  // one. Only who asked first is told of the answer.
  const stored = fromJson(toJson(scrubRecord(action)), null);
  if (
    approval.requestedBy !== origin.by ||
    !isDeepStrictEqual(open?.action, stored)
  ) {
    throw conflict(
      `Decision ${approval.ref} already asks about this channel. Read its answer with approvals_pending and the ref.`
    );
  }
  return approval;
};
