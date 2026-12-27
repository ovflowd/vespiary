import { inboxOwner } from '#access/principal.mjs';
import { ADMIN_EVENT_TYPES } from '#services/log-levels.mjs';
import { canReadAlert } from '#services/notification-posts.mjs';
import { inboxRecipient } from '#services/notifications.mjs';

import { readerOf } from './rights.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Auth } from '../types.d.ts' */
/** @typedef {(event: VespiaryEvent) => Promise<VespiaryEvent | null>} EventFilter */
export const PRIVATE_PREFIX = 'webchat.';

/**
 * Personal events follow the same recipient across tabs, replay and nodes,
 * including for project-limited people and owners.
 * @param {Auth} auth - Current caller
 * @param {Services} services - Current access grants
 * @param {{filter:EventFilter}|null} scope - Project filter
 * @returns {EventFilter} Visible events
 */
export const callerFilter = (auth, services, scope) => {
  const recipient = inboxRecipient(inboxOwner(auth));
  return async event => {
    if (event.type === 'notification.read') {
      return event.data.recipient === recipient ? event : null;
    }
    if (event.type.startsWith(PRIVATE_PREFIX)) {
      return auth.via === 'web' &&
        auth.personId &&
        event.data.personId === auth.personId
        ? event
        : null;
    }
    // It only refreshes open pages: scripts and the CLI would print it.
    if (event.type === 'data.changed') {
      return auth.via === 'web' ? event : null;
    }
    if (event.type === 'alert' && auth.personId) {
      const person = await readerOf(services, auth);
      const allowed = await canReadAlert(services, event, person);
      return allowed ? event : null;
    }
    if (auth.role !== 'admin' && ADMIN_EVENT_TYPES.includes(event.type)) {
      return null;
    }
    return scope ? scope.filter(event) : event;
  };
};
