import { isDeepStrictEqual } from 'node:util';

import { scrubText } from '#core/scrub.mjs';

import { DELIVERY_RETRY_MS } from './constants.mjs';
import { currentAudience } from './notification-audience.mjs';
import { retryAt, takeBudget } from './notification-budget.mjs';

/** @import { ChannelRuntime, DeliveryResult, HubDeps, OutboundMessage } from './types.d.ts' */

/**
 * Only the internal reporters can supply a group summary. Direct messages,
 * mentions and public notify calls never have a group route.
 * @param {OutboundMessage} message - Prepared notice
 * @param {ChannelRuntime} runtime - Candidate channel
 * @returns {boolean} Whether this channel replaces its DMs with a group post
 */
export const postsToGroup = (message, { config }) => {
  if (
    !message.groupText ||
    message.dm ||
    message.mentionSenderId ||
    !config.enabled ||
    !config.group ||
    !config.groupMessages
  ) {
    return false;
  }
  switch (message.kind) {
    case 'approval':
      return (
        Boolean(message.approvalId && message.ref) &&
        config.groupMessages.includes('approvals')
      );
    case 'alert':
      return (
        message.alertEventId !== undefined &&
        config.groupMessages.includes('alerts')
      );
    case 'progress':
    case 'brief':
      return config.progress && config.groupMessages.includes(message.kind);
    default:
      return false;
  }
};

/**
 * Post once per channel, rechecking the audience, leader and configured group
 * before sending. Never include a private title, mention or body.
 * @param {HubDeps} deps - Leader and store
 * @param {ChannelRuntime} runtime - Selected channel
 * @param {{message:OutboundMessage,done:Set<string>,result:DeliveryResult}} delivery - Retry state
 * @returns {Promise<void>}
 */
export const postNotice = async (deps, runtime, { message, done, result }) => {
  const { hub, services } = deps;
  const { id, config, platform } = runtime;
  const key = `group:${id}`;
  if (done.has(key) || !message.groupText) {
    return;
  }
  const fresh = await currentAudience(deps, message);
  if (!fresh?.people.length || fresh.message.projectId !== message.projectId) {
    return;
  }
  const settings = await services.settings.get('messaging');
  const current = settings.channels.find(channel => channel.id === id);
  const leading = await hub.leading();
  if (
    !platform ||
    !isDeepStrictEqual(config, current) ||
    !leading ||
    hub.runtime(id) !== runtime ||
    runtime.platform !== platform
  ) {
    retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);
    return;
  }
  const slot = takeBudget(deps, message, runtime);
  if (slot.nextAt !== null) {
    retryAt(result, slot.nextAt);
    return;
  }
  const text = hub.format(runtime, {
    kind: message.kind,
    ref: message.ref,
    text: message.groupText,
  });
  try {
    await platform.sendGroup({ text: scrubText(text, Infinity) });
    runtime.stats.sent += 1;
    done.add(key);
    result.sent += 1;
  } catch (error) {
    if (slot.budget) {
      hub.limiter.release(slot.budget);
    }
    runtime.stats.failed += 1;
    deps.log.warn({ err: error, channel: id }, 'group notification failed');
    retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);
  }
};
