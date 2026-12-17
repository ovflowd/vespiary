/** @import { Check, Client } from '../types.d.ts' */

/**
 * The git checks the daemon computes from its stored state: the identity
 * commits fall back to, profiles whose key is not registered, and tokens that
 * failed their test or expire soon. A satellite has none of its own (it uses
 * the primary's), and a daemon older than git profiles has no such route.
 *
 * @param {() => Promise<Client>} connect - Connects to the daemon
 * @param {{ up: boolean, satellite: boolean }} state - Whether the daemon
 * answered, and whether this node is a satellite
 * @returns {Promise<Check[]>} The checks
 */
export const gitChecks = async (connect, { up, satellite }) => {
  const skip = { id: 'git-profiles', label: 'git accounts and profiles' };
  if (!up) {
    return [{ ...skip, status: 'skip', detail: 'needs the daemon' }];
  }

  if (satellite) {
    return [
      { ...skip, status: 'skip', detail: "a satellite uses the primary's" },
    ];
  }

  try {
    const client = await connect();
    const body = await client.get('/git/doctor');

    return body.checks;
  } catch (error) {
    return [
      { ...skip, status: 'skip', detail: /** @type {Error} */ (error).message },
    ];
  }
};
