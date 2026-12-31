import { DAY_MS } from '#core/constants.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { lockPeople } from './people-basics.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Identities,
 *   IdentityName,
 *   Platform,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

/** How long a name looked up from a platform counts as current. */
export const IDENTITY_NAME_TTL_MS = DAY_MS;

/**
 * The key a name is stored under.
 *
 * @param {string} platform - The chat platform
 * @param {string} id - The id on it, as `identities` stores it
 * @returns {string} `platform:id`
 */
export const nameKey = (platform, id) => `${platform}:${id}`;

/**
 * Writes an id the way the platform reports senders: WhatsApp gives bare
 * digits, so `+49 151 1234` is stored as `491511234` and matches. A LID keeps
 * its `@lid`, or its digits would pass for a phone number.
 *
 * @param {string} platform - The chat platform
 * @param {string} id - The id as typed
 * @returns {string} The id as stored
 */
export const normalizeId = (platform, id) =>
  platform === 'whatsapp' && /^\+?[\d\s().-]+$/.test(id)
    ? id.replaceAll(/\D/g, '')
    : id;

/**
 * @param {Identities} before - The ids a person has
 * @param {Identities} after - Those they would have
 * @returns {boolean} True when one of these is new to them, in any spelling
 */
export const newIds = (before, after) =>
  Object.entries(after).some(([platform, ids]) => {
    const held = new Set(
      before[/** @type {Platform} */ (platform)]?.map(id =>
        normalizeId(platform, id)
      )
    );

    return (ids ?? []).some(id => !held.has(normalizeId(platform, id)));
  });

/**
 * A new list of ids with those the person has already first, so that what goes
 * to their first account does not move to one just added.
 *
 * @param {Identities} before - The ids a person has
 * @param {Identities} after - Those they would have, normalized
 * @returns {Identities} The same ids, the held ones first
 */
export const heldFirst = (before, after) =>
  Object.fromEntries(
    Object.entries(after).map(([platform, ids]) => {
      const held = new Set(
        before[/** @type {Platform} */ (platform)]?.map(id =>
          normalizeId(platform, id)
        )
      );

      return [
        platform,
        (ids ?? []).toSorted(
          (a, b) => Number(held.has(b)) - Number(held.has(a))
        ),
      ];
    })
  );

/**
 * The names of a person's row, of the identities it still holds: an unlinked
 * identity's name goes with it.
 *
 * @param {Row} row - The `people` row
 * @returns {Record<string, IdentityName>} The names, by `platform:id`
 */
export const namesOf = row => {
  /** @type {Identities} */
  const identities = fromJson(row.identities, {});
  /** @type {Record<string, IdentityName>} */
  const stored = fromJson(row.identity_names, {});
  const linked = new Set(
    Object.entries(identities).flatMap(([platform, ids]) =>
      (ids ?? []).map(id => nameKey(platform, id))
    )
  );

  return Object.fromEntries(
    Object.entries(stored).filter(([key]) => linked.has(key))
  );
};

/**
 * Whether an identity's name was learned less than a day ago.
 *
 * @param {Record<string, IdentityName>} names - A person's names
 * @param {string} key - The identity's key
 * @param {number} now - The time now
 * @returns {boolean} True when it need not be looked up again
 */
export const nameIsFresh = (names, key, now) => {
  const known = names[key];

  return Boolean(known && now - known.at < IDENTITY_NAME_TTL_MS);
};

/**
 * @typedef {object} SeenName
 * @property {Platform} platform - The chat platform
 * @property {string} id - The identity, as `identities` stores it
 * @property {string | null} [displayName] - The name the platform shows
 * @property {string | null} [username] - The handle, without `@`
 * @property {boolean} [looked] - A bot looked it up: with no name, it is
 * still not looked up again for a day
 */

/**
 * What a sighting would store, or null when nothing changes: a name it
 * leaves out keeps the one known before, and the same names still fresh are
 * not written again.
 *
 * @param {Record<string, IdentityName>} names - A person's names
 * @param {SeenName} seen - The identity and the names the platform gave
 * @param {number} now - The time now
 * @returns {{ key: string, name: IdentityName } | null} The entry to write
 */
export const nameUpdate = (names, seen, now) => {
  if (!seen.displayName && !seen.username && !seen.looked) {
    return null;
  }

  const key = nameKey(seen.platform, normalizeId(seen.platform, seen.id));
  const known = names[key];
  const displayName = seen.displayName || known?.displayName || null;
  const username = seen.username || known?.username || null;
  const same =
    known &&
    known.displayName === displayName &&
    known.username === username &&
    nameIsFresh(names, key, now);

  return same ? null : { key, name: { displayName, username, at: now } };
};

/**
 * Remembers what a platform calls one of a person's identities, as
 * `nameUpdate` says, under the people lock so two sightings at once both
 * keep their name.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} personId - The person
 * @param {SeenName} seen - The identity and the names the platform gave
 * @returns {Promise<boolean>} True when it wrote
 */
export const learnIdentityName = (deps, personId, seen) =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const row = await deps.store.get(
      'SELECT identity_names FROM people WHERE id = ?',
      [personId]
    );
    /** @type {Record<string, IdentityName>} */
    const names = row ? fromJson(row.identity_names, {}) : {};
    const update = row ? nameUpdate(names, seen, deps.clock.now()) : null;
    if (!update) {
      return false;
    }

    names[update.key] = update.name;
    await deps.store.run('UPDATE people SET identity_names = ? WHERE id = ?', [
      toJson(names),
      personId,
    ]);

    return true;
  });
