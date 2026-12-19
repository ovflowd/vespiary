import { hasErrorCode } from '#core/errors.mjs';
import {
  deliverySchema,
  digestLine,
  inboxOf,
} from '#services/notifications.mjs';
import { listensTo } from '#services/permissions.mjs';

import { identityOn } from './model.mjs';
import { dmOn } from './notifier.mjs';
import { internalNotifySchema } from './outbox.mjs';

/** @import {HubDeps} from './types.d.ts' */
/** @import {Person} from '#services/types.d.ts' */

/**
 * Equal hours turn off the quiet period. Hours use UTC across all nodes.
 * @param {number} start - First quiet hour
 * @param {number} end - First audible hour
 * @param {number} hour - Current UTC hour
 * @returns {boolean} Whether muted
 */
export const quiet = (start, end, hour) =>
  start > end ? hour >= start || hour < end : hour >= start && hour < end;

/**
 * Identify linked accounts that still need proof from the delivery bot.
 * @param {HubDeps['services']} services - Current data
 * @param {string} personId - Signed-in person
 * @returns Platforms awaiting confirmation
 */
export const unconfirmedChats = async (services, personId) => {
  const person = await services.people.get(personId);
  const { channels } = await services.settings.get('messaging');
  const pending = [];
  for (const platform of /** @type {const} */ (['telegram', 'discord'])) {
    const id = identityOn(person, platform);
    const bot = channels.find(
      channel =>
        channel.platform === platform &&
        channel.enabled &&
        channel.dm &&
        listensTo(person, { channelId: channel.id, chatKind: 'dm' })
    );
    if (id && bot) {
      const confirmed = await services.people.verifiedDm(person, platform, {
        channelId: bot.id,
        id,
      });
      if (!confirmed) {
        pending.push(platform);
      }
    }
  }
  return pending;
};

/**
 * Resolve a permitted bot and verify its private destination.
 * @param {HubDeps} deps - Messaging
 * @param {Person} person - Current recipient
 * @param {'telegram'|'discord'|'web'} channel - Preferred platform
 */
const privateRuntime = async ({ services, hub }, person, channel) => {
  const runtime = hub
    .runtimes()
    .find(
      r =>
        r.config.platform === channel &&
        r.config.enabled &&
        r.config.dm &&
        listensTo(person, { channelId: r.id, chatKind: 'dm' })
    );
  if (!runtime) {
    return null;
  }
  if (channel !== 'web') {
    const verified = await services.people.verifiedDm(person, channel, {
      channelId: runtime.id,
      id: identityOn(person, channel),
    });
    if (!verified) {
      return null;
    }
  }
  return runtime;
};

/**
 * A recipient may have been removed since the sweep began.
 * @param {HubDeps['services']} services - Current data
 * @param {string} personId - Recipient id
 */
const recipient = async (services, personId) => {
  try {
    return await services.people.get(personId, { idOnly: true });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return;
    }
    throw error;
  }
};

/**
 * Send at most one digest per platform per minute, privately. Recheck
 * visibility before each send so queued items cannot survive a role change.
 * @param {HubDeps} deps - Leader messaging
 * @param {string} personId - Recipient id
 * @returns {Promise<void>}
 */
const deliverPerson = async (deps, personId) => {
  const { services, clock } = deps;
  const owner = `person:${personId}`;
  const raw = await services.kv.get('notification-delivery', owner);
  if (!raw) {
    return;
  }
  for (const channel of new Set(deliverySchema.parse(raw).channels)) {
    const id = `${owner}:${channel}`;
    const previous = await services.kv.get('notification-sent', id);
    const person = await recipient(services, personId);
    if (!person) {
      return;
    }
    const current = await services.kv.get('notification-delivery', owner);
    if (!current) {
      return;
    }
    const { kinds, channels, start, end } = deliverySchema.parse(current);
    const now = clock.now();
    if (
      !kinds.length ||
      !channels.includes(channel) ||
      quiet(start, end, new Date(now).getUTCHours())
    ) {
      continue;
    }
    const runtime = await privateRuntime(deps, person, channel);
    if (!runtime) {
      continue;
    }
    const { items } = await inboxOf(services, person, now);
    const seen = new Set(previous);
    const pending = items
      .filter(
        row =>
          !row.read && kinds.some(k => k === row.kind) && !seen.has(row.key)
      )
      .slice(0, 10);
    if (!pending.length) {
      continue;
    }
    const keys = pending.map(row => row.key);
    const message = internalNotifySchema.parse({
      kind: 'info',
      text: pending.map(digestLine).join('\n'),
      dm: true,
      notificationKeys: channel === 'web' ? keys : undefined,
    });
    const sent = await dmOn(deps, runtime, person, message);
    if (sent === 'sent') {
      await services.kv.set(
        'notification-sent',
        id,
        [...seen, ...keys].slice(-1000)
      );
    }
  }
};

/**
 * Only the leader's hub runs this timer.
 * @param {HubDeps} deps - Messaging
 * @returns {Promise<void>}
 */
export const deliverInbox = async deps => {
  const active = await deps.hub.leading();
  if (!active) {
    return;
  }
  const people = await deps.services.people.list();
  for (const person of people.slice(0, 100)) {
    await deliverPerson(deps, person.id);
  }
};
