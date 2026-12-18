import { nameIsFresh, nameKey } from '#services/identity-names.mjs';

import { statusOf } from './channel-runtime.mjs';

/** @import { Person, Platform as PersonPlatform, Services } from '#services/types.d.ts' */
/** @import { ChannelRuntime, Platform } from './types.d.ts' */

/**
 * A connected channel of a platform that can look its users up.
 *
 * @param {ChannelRuntime[]} runtimes - The running channels
 * @param {string} platform - The chat platform
 * @returns {Platform | null} Its adapter, or null when none is connected
 */
const directoryOf = (runtimes, platform) =>
  runtimes.find(
    runtime =>
      runtime.config.platform === platform &&
      typeof runtime.platform?.describeUser === 'function' &&
      statusOf(runtime).status === 'connected'
  )?.platform ?? null;

/**
 * @typedef {object} LookupDeps
 * @property {Services} services - The people service, to store the names
 * @property {ChannelRuntime[]} runtimes - The running channels
 * @property {number} now - The time now
 */

/**
 * Asks the connected bots for the names behind people's chat identities, for
 * those not looked up or learned in the last day (all of them with
 * `force`). Platforms without a connected channel are skipped; a user a bot
 * cannot see is noted as looked up, so it is not asked again for a day.
 *
 * @param {LookupDeps} deps - The services, the channels and the time
 * @param {Person[]} people - Whose identities to look up
 * @param {{ force?: boolean }} [options] - Look up fresh names too
 * @returns {Promise<{ looked: number, learned: number }>} How many identities
 * were looked up, and how many names changed
 */
export const lookUpIdentityNames = async (
  { services, runtimes, now },
  people,
  { force = false } = {}
) => {
  let looked = 0;
  let learned = 0;

  for (const person of people) {
    for (const [platform, ids] of Object.entries(person.identities)) {
      const directory = directoryOf(runtimes, platform);
      const due = (ids ?? []).filter(
        id =>
          force ||
          !nameIsFresh(person.identityNames, nameKey(platform, id), now)
      );

      for (const id of directory ? due : []) {
        looked += 1;
        const names = await directory?.describeUser?.(id).catch(() => null);
        const wrote = await services.people.learnIdentityName(person.id, {
          platform: /** @type {PersonPlatform} */ (platform),
          id,
          ...names,
          looked: true,
        });
        learned += wrote && (names?.displayName || names?.username) ? 1 : 0;
      }
    }
  }

  return { looked, learned };
};
