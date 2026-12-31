import { setTimeout as sleep } from 'node:timers/promises';

import { HOST_TIMEOUT_MS } from '#git/constants.mjs';

import { createLeasesService } from './leases.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/** Longer than the one request it covers can take. */
const LEASE_MS = 2 * HOST_TIMEOUT_MS;

/** How often another server looks whether the refresh is done. */
const POLL_MS = 250;

/** A wait this long is worth a line in the log. */
const PATIENCE_MS = 5000;

/** @typedef {{ token: string, expiresAt: number | null }} Refreshed */

/**
 * Refreshes the login of an account while no other server does: a host takes a
 * refresh token once, and may end the whole login at a second use. Holds
 * because of the lease, one per account. Whoever waited for it has to read the
 * login again, so `refresh` does that first. Never inside a transaction. The
 * holder is the node, so that one that was killed meanwhile does not wait for
 * itself when it starts again: within a server the callers take turns before.
 *
 * @param {ServiceDeps} deps - The store, transactor, node id, log and clock
 * @param {string} accountId - The account
 * @param {() => Promise<Refreshed>} refresh - Reads the login and refreshes it
 * when it still has to be
 * @returns {Promise<Refreshed>} What `refresh` returned
 */
export const refreshAlone = async (deps, accountId, refresh) => {
  const leases = createLeasesService(deps);
  const name = `git-refresh:${accountId}`;
  const holder = deps.nodeId;
  let taken = await leases.acquire(name, holder, LEASE_MS);

  for (let waited = POLL_MS; !taken.acquired; waited += POLL_MS) {
    if (waited === PATIENCE_MS) {
      deps.log.warn(
        { accountId, holder: taken.lease?.holder },
        'waiting for another server to refresh the login of a git account'
      );
    }

    await sleep(POLL_MS);
    taken = await leases.acquire(name, holder, LEASE_MS);
  }

  try {
    return await refresh();
  } finally {
    await leases.release(name, holder, taken.lease?.epoch ?? 0);
  }
};
