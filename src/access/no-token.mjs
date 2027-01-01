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
