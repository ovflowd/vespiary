import { isDeepStrictEqual } from 'node:util';

import { forbidden } from '#core/errors.mjs';
import { signInSettings } from '#services/settings-owners.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { SettingsChange } from '#services/types.d.ts' */

/**
 * Who the people are and how they sign in is changed in person: no token may,
 * whatever it may do otherwise. A route that changes it is marked `noToken`
 * (`mountRoutes`), and a new one needs the mark too.
 *
 * @param {Auth | null | undefined} auth - The caller, if any
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for a token
 */
export const assertNoToken = auth => {
  if (auth?.via === 'token') {
    throw forbidden(
      'no token can change people, groups or how somebody signs in: do it on the dashboard, or with the `vespiary` command on the server'
    );
  }
};

/**
 * The same for the settings that decide it, which share their routes with
 * settings a token may change.
 *
 * @param {Auth} auth - The caller
 * @param {SettingsChange[]} changes - The sections, before and after
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for a token that would change one
 */
export const assertNoTokenSignIn = (auth, changes) => {
  const touched = changes.some(
    ({ section, before, after }) =>
      signInSettings(section, before, after).length > 0
  );

  if (touched) {
    assertNoToken(auth);
  }
};

/**
 * The token guard tells owners in chat, so no token may take that away. Also a
 * route that does not write the settings says so with this.
 *
 * @param {Auth | null | undefined} auth - The caller, if any
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for a token
 */
export const assertTokenKeepsChat = auth => {
  if (auth?.via === 'token') {
    throw forbidden(
      'no token can remove, turn off or disconnect a chat channel, or change its secrets: the token guard tells owners there. Do it on the dashboard, or with the `vespiary` command on the server'
    );
  }
};

/**
 * @param {any} before - The messaging settings
 * @param {any} after - As they would be
 * @returns {boolean} Whether a channel reaches less than it did
 */
const cutsChat = (before, after) =>
  (before.web?.enabled && !after.web?.enabled) ||
  before.channels.some((/** @type {any} */ channel) => {
    const next = after.channels.find(
      (/** @type {any} */ item) => item.id === channel.id
    );

    return (
      !next ||
      next.platform !== channel.platform ||
      (channel.enabled && !next.enabled) ||
      (channel.dm && !next.dm) ||
      !isDeepStrictEqual(next.secrets, channel.secrets)
    );
  });

/**
 * `assertTokenKeepsChat` for a write of the settings.
 *
 * @param {Auth} auth - The caller
 * @param {SettingsChange[]} changes - The sections, before and after
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN` for a token that would cut a channel
 */
export const assertNoTokenCutsChat = (auth, changes) => {
  const cut = changes.some(
    ({ section, before, after }) =>
      section === 'messaging' && cutsChat(before, after)
  );

  if (cut) {
    assertTokenKeepsChat(auth);
  }
};
