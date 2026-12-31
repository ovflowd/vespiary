import { isDeepStrictEqual } from 'node:util';

import { unreadOccurrences } from '#services/notification-groups.mjs';
import { inboxOf, deliverySchema } from '#services/notifications.mjs';

import { lookupRecipient } from '../direct-message.mjs';
import { deliveryFilter, scheduled } from '../notification-delivery.mjs';
import { silent } from '../schedule.mjs';

/** @import {Services,Person} from '#services/types.d.ts' */
/** @import {OccurrenceGroups} from '#services/notification-groups.mjs' */
/** @import {Item} from '#services/notification-sources.mjs' */
/** @import {HubDeps} from '../types.d.ts' */
/** @typedef {HubDeps & {fetch?:typeof fetch}} PushDeps */

/** Only fixed wire kinds leave the daemon.
 * @param {Item} item - Eligible inbox item
 * @returns {string} Browser category
 */
function kindOf(item) {
  if (item.kind === 'job' && item.state === 'failed') {
    return 'job-failed';
  }
  if (item.kind === 'activity' && item.activity === 'finished') {
    return 'job-finished';
  }
  return item.activity === 'usage' ? 'usage' : item.kind;
}

/** Submit an explicit test for a signed-in device.
 * @param {Services} services - Current daemon
 * @param {string} person - Current person
 * @param {string} id - Device
 * @returns {Promise<boolean>} Whether the push service took it
 */
export async function testDevice(services, person, id) {
  const sent = await services.withNotificationLock(person, null, async () => {
    const current = await lookupRecipient(services, person);
    if (!current?.groups.length) {
      return;
    }
    return services.pushDevices.start(person, id, {
      message: { kind: 'test', more: false },
      keys: [],
    });
  });
  const accepted = await sent?.complete();
  return accepted === true;
}

/**
 * A legacy key covered its group at the time, including earlier
 * occurrences. A newer occurrence still needs its own acknowledgement.
 * @param {Services['pushDevices']} devices - Shared browser delivery state
 * @param {string} person - Device owner
 * @param {Awaited<ReturnType<Services['pushDevices']['due']>>[number]} device - Due browser
 * @param {OccurrenceGroups} groups - Currently visible groups, newest first
 */
async function acknowledgeLegacy(devices, person, device, groups) {
  if (!device.legacy.size) {
    return;
  }
  const keys = [];
  for (const group of groups.values()) {
    const first = group.findIndex(({ row }) => device.legacy.has(row.key));
    if (first < 0) {
      continue;
    }
    for (const { row } of group.slice(first + 1)) {
      if (!device.seen.has(row.key)) {
        keys.push(row.key);
      }
    }
  }
  if (keys.length) {
    await devices.acknowledge(person, device.id, keys);
    for (const key of keys) {
      device.seen.add(key);
    }
  }
}

/** Resolve one live inbox and apply a separate history and cooldown per device.
 * @param {PushDeps} deps - Leader hub
 * @param {string} id - Recipient
 */
async function deliverPerson(deps, id) {
  const { services, clock } = deps;
  const devices = services.pushDevices;
  const person = await lookupRecipient(services, id);
  if (!person?.groups.length) {
    await devices.clear(id);
    return;
  }
  const due = await devices.due(id);
  if (!due.length) {
    return;
  }
  const now = clock.now();
  /** @type {OccurrenceGroups} */
  const occurrenceGroups = new Map();
  const { items, delivery, projectIds } = await inboxOf(services, person, now, {
    occurrenceGroups,
  });
  if (!delivery) {
    return;
  }
  const eligible = unreadOccurrences(items, occurrenceGroups).filter(
    deliveryFilter(delivery, now)
  );
  const started = [];
  try {
    for (const device of due) {
      await acknowledgeLegacy(devices, id, device, occurrenceGroups);
      const cooling = device.last !== null && now - device.last < 600000;
      const fresh = eligible.filter(
        row =>
          !device.seen.has(row.key) &&
          (!cooling ||
            row.kind === 'approval' ||
            row.kind === 'request' ||
            row.severity === 'critical')
      );
      // No channel has this id, so only the rules for all of them apply.
      const pending = scheduled(
        deps,
        '',
        fresh.map(row => ({ row, at: row.at }))
      ).map(({ row }) => row);
      if (!pending.length) {
        continue;
      }
      const submission = await startBatch(deps, device.id, pending, {
        person,
        projectIds,
        delivery,
      });
      started.push(submission);
    }
  } finally {
    // One slow push service must not hold up the other browsers.
    await Promise.all(started.map(submission => submission?.complete()));
  }
}

/** Check grants and preferences once more immediately before submission.
 * @param {PushDeps} deps - Leader hub
 * @param {string} deviceId - Device
 * @param {Item[]} pending - Unsent items in urgency order
 * @param {{person:Person,projectIds:string[]|null,delivery:ReturnType<typeof deliverySchema.parse>}} snapshot - Inbox scope and keys
 * @returns {ReturnType<Services['pushDevices']['start']>} Pending outcome when a request started
 */
function startBatch(deps, deviceId, pending, { person, projectIds, delivery }) {
  const { services, clock, hub, fetch } = deps;
  const { id } = person;
  const kind = kindOf(pending[0]);
  const more = pending.some(row => kindOf(row) !== kind);
  return services.withNotificationLock(
    id,
    projectIds,
    async () => {
      const current = await lookupRecipient(services, id);
      if (
        !current?.groups.length ||
        !isDeepStrictEqual(current.groups, person.groups)
      ) {
        return;
      }
      const prefs = await services.kv.get(
        'notification-delivery',
        `person:${id}`
      );
      if (
        silent(deps) ||
        !isDeepStrictEqual(delivery, deliverySchema.safeParse(prefs).data) ||
        !pending.every(deliveryFilter(delivery, clock.now()))
      ) {
        return;
      }
      return services.pushDevices.start(id, deviceId, {
        message: { kind, more },
        keys: pending.map(row => row.key),
        leading: hub.leading,
        request: fetch,
      });
    },
    true
  );
}

/** Keep one person's failure from ending the sweep for everybody.
 * @param {PushDeps} deps - Leader hub
 * @param {string} id - Recipient
 */
async function attempt(deps, id) {
  try {
    await deliverPerson(deps, id);
  } catch (error) {
    deps.log.warn({ err: error, personId: id }, 'browser notification failed');
  }
}

/** Run independently of the chat digest, with at most four recipients active.
 * @param {PushDeps} deps - Leader hub
 */
export async function deliverPush(deps) {
  const active = await deps.hub.leading();
  if (!active) {
    return;
  }
  const people = await deps.services.pushDevices.people();
  for (let i = 0; i < people.length; i += 4) {
    await Promise.all(people.slice(i, i + 4).map(id => attempt(deps, id)));
  }
}
