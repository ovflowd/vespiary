import { publicEventData } from '#services/logs/redaction.mjs';

import { alertBody } from './alert-body.mjs';
import { enqueueInternal } from './outbox.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { HubDeps } from './types.d.ts' */

/**
 * Tells the owners of an alert of the token guard, and privately the person
 * whose token it is about. Whoever holds a token may be able to set what chat
 * sends, so nothing of that counts here: no category means no notification
 * rule and no quiet hours, and no group summary means no group takes the place
 * of the private message. Neither kind of message has an hourly limit.
 *
 * @param {HubDeps} deps - Services and clock
 * @param {VespiaryEvent} event - The `alert` event
 * @returns {Promise<void>}
 */
export const tellOfToken = async ({ services, clock }, event) => {
  const data = /** @type {Record<string, any>} */ (publicEventData(event.data));
  const people = await services.people.list();
  const person = people.find(item => item.id === data.tellPerson);
  const { text } = await alertBody(services, event, {
    data,
    category: 'errors',
    project: null,
  });
  const message = { kind: /** @type {const} */ ('alert'), text };

  if (person && !person.roles.includes('owner')) {
    await enqueueInternal(
      services,
      { ...message, recipientIds: [person.id], dm: true },
      clock.now()
    );
  }

  await enqueueInternal(
    services,
    { ...message, alertEventId: event.id, ownerOnly: true },
    clock.now()
  );
};
