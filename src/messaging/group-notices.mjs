import { isDeepStrictEqual } from 'node:util';

import { isVespiaryError } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';

import { DELIVERY_RETRY_MS } from './constants.mjs';
import { currentAudience } from './notification-audience.mjs';
import { retryAt, takeBudget } from './notification-budget.mjs';
import { silent } from './schedule.mjs';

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

/** Slack's reasons that a later attempt may not meet. */
const SLACK_TEMPORARY = new Set([
  'fatal_error',
  'internal_error',
  'ratelimited',
  'request_timeout',
  'service_unavailable',
]);

/** Client errors that pass: a timeout, a closed connection and a rate limit. */
const PASSING_STATUSES = new Set([408, 428, 429]);

/**
 * @param {any} error - What the adapter threw
 * @returns {number} The status Telegram, WhatsApp or Discord answered with, or
 * not a number
 */
const answeredStatus = error => {
  // WhatsApp names a server's answer in `data` and a socket fault in `output`.
  const data = typeof error?.data === 'number' ? error.data : null;
  return Number(
    error?.error_code ?? data ?? error?.output?.statusCode ?? error?.status
  );
};

/**
 * Tells a refusal that a retry will not change, such as a removed bot or a
 * deleted group. Lost connections, timeouts, rate limits and server faults are
 * not refusals.
 *
 * @param {any} error - What the adapter threw
 * @returns {boolean} Whether to give up on the group
 */
const refused = error => {
  if (isVespiaryError(error)) {
    return error.code !== 'E_UNAVAILABLE';
  }
  if (error?.code === 'slack_webapi_platform_error') {
    return !SLACK_TEMPORARY.has(error.data?.error);
  }
  const status = answeredStatus(error);
  return status >= 400 && status < 500 && !PASSING_STATUSES.has(status);
};

/** `messaging brief --send` has no category and ignores quiet hours.
 * @param {HubDeps} deps - Current time and settings
 * @param {OutboundMessage} message - Group notice
 * @returns {boolean} Whether quiet hours hold it back
 */
const muted = (deps, { kind, category }) =>
  (kind !== 'brief' || Boolean(category)) && silent(deps);

/**
 * Post once per channel, rechecking the audience, leader and configured group
 * before sending. Never include a private title, mention or body.
 * @param {HubDeps} deps - Leader and store
 * @param {ChannelRuntime} runtime - Selected channel
 * @param {{message:OutboundMessage,done:Set<string>,result:DeliveryResult, originals?:OutboundMessage[]}} delivery - Retry state
 * @returns {Promise<'sent'|'retry'|'limited'|'refused'>} Only a refusal moves
 * the notice to this channel's private routes
 */
export const postNotice = async (
  deps,
  runtime,
  { message, done, result, originals = [message] }
) => {
  const { hub, services } = deps;
  const { id, config, platform } = runtime;
  const key = `group:${id}`;
  if (done.has(key) || !message.groupText) {
    return 'retry';
  }
  const allowed = await stillVisible(deps, originals);
  if (!allowed) {
    return 'retry';
  }
  const settings = await services.settings.get('messaging');
  const current = settings.channels.find(channel => channel.id === id);
  const leading = await hub.leading();
  if (
    muted(deps, message) ||
    !platform ||
    !isDeepStrictEqual(config, current) ||
    !leading ||
    hub.runtime(id) !== runtime ||
    runtime.platform !== platform
  ) {
    retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);
    return 'retry';
  }
  const slot = takeBudget(deps, originals, runtime);
  if (slot.nextAt !== null) {
    retryAt(result, slot.nextAt);
    return 'limited';
  }
  const text = hub.format(runtime, {
    kind: message.kind,
    category: message.category,
    replyTo: message.replyTo,
    digest: message.digest,
    ref: message.ref,
    text: message.groupText,
  });
  try {
    await platform.sendGroup({ text: scrubText(text, Infinity) });
    runtime.stats.sent += 1;
    done.add(key);
    result.sent += 1;
    return 'sent';
  } catch (error) {
    slot.release();
    runtime.stats.failed += 1;
    deps.log.warn({ err: error, channel: id }, 'group notification failed');
    if (refused(error)) {
      return 'refused';
    }
    retryAt(result, deps.clock.now() + DELIVERY_RETRY_MS);
  }
  return 'retry';
};

/** @param {HubDeps} deps - Current resources
 * @param {OutboundMessage[]} originals - Every notice being summarized
 * @returns {Promise<boolean>} Each event still has an audience
 */
const stillVisible = async (deps, originals) => {
  for (const item of originals) {
    const fresh = await currentAudience(deps, item);
    if (
      !fresh?.people.length ||
      !fresh.message.groupText ||
      fresh.message.projectId !== item.projectId
    ) {
      return false;
    }
  }
  return true;
};
