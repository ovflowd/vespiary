import { hearsEvent } from '#access/feeds.mjs';
import { inboxOwner } from '#access/principal.mjs';
import { withoutChatIdentities } from '#services/chat-identities.mjs';
import { ADMIN_EVENT_TYPES } from '#services/log-levels.mjs';
import { readableAlerts } from '#services/notification-posts.mjs';
import { inboxRecipient } from '#services/notifications.mjs';

import { readerOf } from './rights.mjs';
import { othersDmCheck } from './scope/events.mjs';
import { dmKnownBy } from './scope/visibility.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Person, Services } from '#services/types.d.ts' */
/** @import { Auth } from '../types.d.ts' */
/** @import { EventView } from './scope/events.mjs' */
/** @typedef {EventView['filter']} EventFilter */
export const PRIVATE_PREFIX = 'webchat.';

/**
 * Leaves out the alerts a person may not read. An alert is checked against the
 * person as they are when it is asked for, or was looked up with its page.
 *
 * @param {Services} services - Current jobs and projects
 * @param {() => Promise<Person>} currentPerson - The person now
 * @returns {EventView} The alerts they may read, and nothing for other events
 */
export const alertView = (services, currentPerson) => {
  /** @type {WeakMap<VespiaryEvent, boolean>} */
  const checked = new WeakMap();

  /** @type {EventView['load']} */
  const load = async events => {
    const alerts = events.filter(event => event.type === 'alert');

    if (alerts.length === 0) {
      return;
    }

    const person = await currentPerson();
    const readable = await readableAlerts(services, alerts, person);

    for (const alert of alerts) {
      checked.set(alert, readable.has(alert));
    }
  };

  return {
    load,

    /** @type {EventFilter} */
    filter: async event => {
      if (!checked.has(event)) {
        await load([event]);
      }

      return checked.get(event) ? event : null;
    },
  };
};

/**
 * Personal events follow the same recipient across tabs, replay and nodes,
 * including for project-limited people and owners.
 * @param {Auth} auth - Current caller
 * @param {Services} services - Current access grants
 * @param {EventView|null} scope - Project filter
 * @returns {EventView} Visible events
 */
export const callerFilter = (auth, services, scope) => {
  const recipient = inboxRecipient(inboxOwner(auth));
  const alerts = auth.personId
    ? alertView(services, () => readerOf(services, auth))
    : null;
  /** @type {EventFilter} */
  const filter = async event => {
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
    if (!hearsEvent(auth, event.type)) {
      return null;
    }
    if (event.type === 'alert' && alerts) {
      return alerts.filter(event);
    }
    if (auth.role !== 'admin' && ADMIN_EVENT_TYPES.includes(event.type)) {
      return null;
    }
    return scope ? scope.filter(event) : event;
  };

  /** @type {EventView['load']} */
  const load = async events => {
    await alerts?.load(events);
    await scope?.load(events.filter(({ type }) => type !== 'alert' || !alerts));
  };
  const visible = withoutOthersDms(auth, services, { filter, load });

  if (auth.role === 'admin') {
    return visible;
  }

  return {
    load: visible.load,

    /** @type {EventFilter} */
    filter: async event => {
      const shown = await visible.filter(event);

      // A person's own dashboard chat is theirs to read whole.
      if (!shown || shown.type.startsWith(PRIVATE_PREFIX)) {
        return shown;
      }

      return { ...shown, data: withoutChatIdentities(shown.data) };
    },
  };
};

/**
 * Leaves out the events of private chat requests the caller may not know of.
 *
 * @param {Auth} auth - Current caller
 * @param {Services} services - The requests
 * @param {EventView} view - What else the caller may hear
 * @returns {EventView} Visible events
 */
export const withoutOthersDms = (auth, services, view) => {
  const dmReader = dmKnownBy(auth);

  if (dmReader === undefined) {
    return view;
  }

  const others = othersDmCheck(services, dmReader);

  return {
    /** @type {EventView['load']} */
    load: async events => {
      await others.load(events);
      await view.load(events);
    },

    /** @type {EventFilter} */
    filter: async event => {
      if (event.subjectKind === 'request') {
        const hidden = await others.hides(event.subjectId);

        if (hidden) {
          return null;
        }
      }

      return view.filter(event);
    },
  };
};
