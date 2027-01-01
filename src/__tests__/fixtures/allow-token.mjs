/** @import { Store } from '#store/types.d.ts' */

/**
 * As once a person allowed a token from an address on the dashboard: for a
 * test of what a token does, where the token guard would hold its first
 * sensitive action.
 *
 * @param {Pick<Store, 'run'>} store - The database
 * @param {string} tokenId - The token, or the scope the guard knows it by
 * @param {string} [address] - Where it calls from
 * @param {number} [at] - When it was allowed, on the daemon's clock: only a
 * burst that began before it ends with it
 * @returns {Promise<void>}
 */
export const allowToken = async (
  store,
  tokenId,
  address = '127.0.0.1',
  at = 0
) => {
  await store.run(
    `INSERT INTO token_sources
       (token_id, address, client, first_seen, last_seen, requests,
        allowed_by, allowed_at)
     VALUES (?, ?, '', 0, 0, 0, 'cli', ?)
     ON CONFLICT (token_id, address) DO UPDATE SET
       allowed_by = 'cli', allowed_at = excluded.allowed_at`,
    [tokenId, address, at]
  );
};
