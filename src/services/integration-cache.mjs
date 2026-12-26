import { bindOperations } from '#core/operations.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * A cached answer, or null when nothing is cached.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} integrationId - Whose answer
 * @param {string} key - Which answer
 * @returns {Promise<{ body: unknown, fetchedAt: number } | null>} The answer
 * and when it was fetched
 */
const get = async ({ store }, integrationId, key) => {
  const row = await store.get(
    'SELECT * FROM integration_cache WHERE integration_id = ? AND cache_key = ?',
    [integrationId, key]
  );

  if (!row) {
    return null;
  }

  return {
    body: fromJson(row.body, null),
    fetchedAt: Number(row.fetched_at),
  };
};

/**
 * Stores an answer, replacing the one before.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} integrationId - Whose answer
 * @param {string} key - Which answer
 * @param {{ body: unknown }} answer - The answer
 * @returns {Promise<number>} When it was stored
 */
const put = async ({ store, tx, clock }, integrationId, key, answer) => {
  const now = clock.now();

  await tx.run(async () => {
    await store.run(
      'DELETE FROM integration_cache WHERE integration_id = ? AND cache_key = ?',
      [integrationId, key]
    );
    await store.run(
      'INSERT INTO integration_cache (integration_id, cache_key, body, fetched_at) VALUES (?, ?, ?, ?)',
      [integrationId, key, toJson(answer.body), now]
    );
  });

  return now;
};

/**
 * Forgets every answer of an integration, when it is removed or its
 * credential changes: what the old credential reached is no answer for the
 * new one.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {string} integrationId - Whose answers
 * @returns {Promise<void>}
 */
export const forgetIntegration = async ({ store }, integrationId) => {
  await store.run('DELETE FROM integration_cache WHERE integration_id = ?', [
    integrationId,
  ]);
};

/**
 * Answers from integrations kept for a while, such as a Git account's
 * repository listing. Safe to empty at any time.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ get: typeof get, put: typeof put }>} Reads and
 * writes of cached answers.
 */
export const createIntegrationCacheService = deps =>
  bindOperations(deps, { get, put });
