import { isDeepStrictEqual } from 'node:util';

import { inboxOf, deliverySchema } from '#services/notifications.mjs';

import { lookupRecipient } from '../direct-message.mjs';
import { deliveryFilter } from '../notification-delivery.mjs';

/** @import {Clock} from '#core/types.d.ts' */
/** @import {Services,Person} from '#services/types.d.ts' */
/** @import {Item} from '#services/notification-sources.mjs' */
/** @typedef {{services:Services,clock:Clock,leading:()=>Promise<boolean>,fetch?:typeof fetch}} PushDeps */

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
  await sent?.complete();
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
  const { items, delivery, projectIds } = await inboxOf(services, person, now);
  if (!delivery) {
    return;
  }
  const eligible = items
    .filter(row => !row.read)
    .filter(deliveryFilter(delivery, now));
  for (const device of due) {
    const cooling = device.last !== null && now - device.last < 600000;
    const pending = eligible.filter(
      row =>
        !device.seen.has(row.key) &&
        (!cooling ||
          row.kind === 'approval' ||
          row.kind === 'request' ||
          row.severity === 'critical')
    );
    if (!pending.length) {
      continue;
    }
    await deliverBatch(deps, device.id, pending, {
      person,
      projectIds,
      delivery,
    });
  }
}

/** Check grants and preferences once more immediately before submission.
 * @param {PushDeps} deps - Leader hub
 * @param {string} deviceId - Device
 * @param {Item[]} pending - Unsent items in urgency order
 * @param {{person:Person,projectIds:string[]|null,delivery:ReturnType<typeof deliverySchema.parse>}} snapshot - Inbox scope
 */
async function deliverBatch(
  { services, clock, leading, fetch },
  deviceId,
  pending,
  { person, projectIds, delivery }
) {
  const { id } = person;
  const kind = kindOf(pending[0]);
  const more = pending.some(row => kindOf(row) !== kind);
  const sent = await services.withNotificationLock(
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
        !isDeepStrictEqual(delivery, deliverySchema.safeParse(prefs).data) ||
        !pending.every(deliveryFilter(delivery, clock.now()))
      ) {
        return;
      }
      return services.pushDevices.start(id, deviceId, {
        message: { kind, more },
        keys: pending.map(row => row.key),
        leading,
        request: fetch,
      });
    },
    true
  );
  await sent?.complete();
}

/** Run independently of the chat digest, with at most four recipients active.
 * @param {PushDeps} deps - Leader hub
 */
export async function deliverPush(deps) {
  const active = await deps.leading();
  if (!active) {
    return;
  }
  const people = await deps.services.pushDevices.people();
  for (let i = 0; i < people.length; i += 4) {
    await Promise.all(
      people.slice(i, i + 4).map(id => deliverPerson(deps, id))
    );
  }
}
