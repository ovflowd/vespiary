import { asServer } from './people-basics.mjs';

/** @import { EventBus } from '#core/events.mjs' */
/** @import { createPeopleService } from './people.mjs' */
/** @import { Logger } from 'pino' */
/** @import { Person } from './types.d.ts' */

/** @typedef {(personId: string) => Promise<void>} AccessListener */
/** @typedef {ReturnType<typeof createPeopleService>} PeopleOperations */

/**
 * The people service with listeners of changes of people's access: every
 * change of a person's roles, permissions or groups, of a group they are in,
 * and their removal, from the dashboard, chat or the CLI alike, so what they
 * authorized can follow them.
 * Listeners are called once the change is committed; one that fails is
 * logged, as the change stands. Each subscription returns a function
 * that removes its listener.
 *
 * @param {Logger} log - Where a failing listener is logged
 * @param {EventBus} events - Live session invalidation
 * @param {PeopleOperations} people - The people operations
 * @returns {PeopleOperations & { accessChanged: (person: Person) =>
 * Promise<void>, onAccessChange: (listener: AccessListener) => () => void }}
 * The people service with access listeners
 */
export const withAccessFeed = (log, events, people) => {
  /** @type {Set<AccessListener>} */
  const listeners = new Set();

  /**
   * Calls every listener with a person whose access changed.
   *
   * @param {string} personId - The person
   * @returns {Promise<void>}
   */
  const announce = personId =>
    asServer(async () => {
      for (const listener of listeners) {
        try {
          await listener(personId);
        } catch (error) {
          log.warn(
            { err: error, personId },
            "acting on a person's changed access failed"
          );
        }
      }
    });

  /**
   * Tells every listener, and what this person has open, that their access
   * changed. An owner's stays open: they still may do everything.
   *
   * @param {Person} person - The person as they are now
   * @returns {Promise<void>}
   */
  const accessChanged = async person => {
    if (!person.roles.includes('owner')) {
      events.revoke(`person:${person.id}`);
    }
    await announce(person.id);
  };

  return {
    ...people,
    accessChanged,

    /**
     * Changes a person, then tells the listeners.
     *
     * @param {Parameters<PeopleOperations['update']>} args - As the people
     * service takes them
     * @returns {Promise<Person>} The updated person
     */
    update: async (...args) => {
      const person = await people.update(...args);

      await accessChanged(person);

      return person;
    },

    /**
     * Removes a person, then tells the listeners.
     *
     * @param {Parameters<PeopleOperations['remove']>} args - As the people
     * service takes them
     * @returns {ReturnType<PeopleOperations['remove']>} Who was removed, and
     * what went with them
     */
    remove: async (...args) => {
      const removed = await people.remove(...args);

      events.revoke(`person:${removed.person.id}`);
      await announce(removed.person.id);

      return removed;
    },

    /**
     * Calls a listener after every change of a person's access.
     *
     * @param {AccessListener} listener - Called with the person's id
     * @returns {() => void} Stops calling it
     */
    onAccessChange: listener => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
};
