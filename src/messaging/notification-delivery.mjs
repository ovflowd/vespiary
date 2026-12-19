import { deliverySchema, notifications } from '#services/notifications.mjs';
import { listensTo } from '#services/permissions.mjs';
import { readableProjects } from '#services/read-scope.mjs';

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
 * Resolve the same personal visibility used by the dashboard.
 * @param {HubDeps['services']} services - Current data
 * @param {Person} person - Current recipient
 * @param {string} owner - Preference key
 * @param {number} now - Clock
 * @returns Scoped inbox
 */
const inboxOf = async (services, person, owner, now) => {
  const projectIds = await readableProjects(services.projects, person);
  return notifications(
    services,
    {
      owner,
      projectIds,
      personId: projectIds ? person.id : undefined,
      admin: person.roles.includes('owner'),
    },
    now,
    { cursor: 0, limit: 500 }
  );
};

/**
 * Send at most one digest per platform per minute, privately. Recheck
 * visibility on each sweep so queued items cannot survive a role change.
 * @param {HubDeps} deps - Leader messaging
 * @param {Person} person - Current recipient
 * @returns {Promise<void>}
 */
const deliverPerson = async (deps, person) => {
  const { services, clock, hub } = deps;
  const owner = `person:${person.id}`;
  const raw = await services.kv.get('notification-delivery', owner);
  if (!raw) {
    return;
  }
  const { kinds, channels, start, end } = deliverySchema.parse(raw);
  const now = clock.now();
  if (
    !kinds.length ||
    !channels.length ||
    quiet(start, end, new Date(now).getUTCHours())
  ) {
    return;
  }
  const { items } = await inboxOf(services, person, owner, now);
  for (const channel of new Set(channels)) {
    const runtime = hub
      .runtimes()
      .find(
        r =>
          r.config.platform === channel &&
          r.config.dm &&
          listensTo(person, { channelId: r.id, chatKind: 'dm' })
      );
    if (!runtime) {
      continue;
    }
    const id = `${owner}:${channel}`;
    const previous = await services.kv.get('notification-sent', id);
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
    const text = pending
      .map(row => [row.severity, row.title, row.detail].join(' · '))
      .join('\n');
    const sent = await dmOn(
      deps,
      runtime,
      person,
      internalNotifySchema.parse({ kind: 'info', text, dm: true })
    );
    if (sent === 'sent') {
      const keys = [...seen, ...pending.map(row => row.key)].slice(-1000);
      await services.kv.set('notification-sent', id, keys);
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
    await deliverPerson(deps, person);
  }
};
