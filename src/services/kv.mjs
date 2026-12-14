import { bindOperations } from './utils.mjs';

/** @import { KvEntry, KvService, ServiceDeps } from './types.d.ts' */

const SEALED = 'sealed:';

/**
 * The additional data a sealed value is bound to, so it cannot be moved to
 * another key.
 *
 * @param {string} namespace - The namespace
 * @param {string} key - The key
 * @returns {string} The AAD
 */
const aad = (namespace, key) => `kv:${namespace}:${key}`;

/**
 * Reads a value from the store, opening it when sealed.
 *
 * @param {ServiceDeps} deps - The store and the master key
 * @param {string} namespace - The namespace
 * @param {string} key - The key
 * @returns {Promise<any>} The value, or undefined when missing
 */
export const getValue = async ({ store, secrets }, namespace, key) => {
  const row = await store.get(
    'SELECT value FROM kv WHERE namespace = ? AND key = ?',
    [namespace, key]
  );

  if (!row) {
    return undefined;
  }

  const stored = /** @type {string} */ (row.value);

  return JSON.parse(
    stored.startsWith(SEALED)
      ? secrets
          .openString(stored.slice(SEALED.length), aad(namespace, key))
          .toString('utf8')
      : stored
  );
};

/**
 * Writes a value, sealed with the master key when asked.
 *
 * @param {ServiceDeps} deps - The store, the master key and the clock
 * @param {KvEntry} entry - Where to write what, and whether to seal it
 * @returns {Promise<void>}
 */
export const setValue = async (
  { store, secrets, clock },
  { namespace, key, value, encrypt }
) => {
  const json = JSON.stringify(value ?? null);
  const stored = encrypt
    ? `${SEALED}${secrets.sealToString(json, aad(namespace, key))}`
    : json;

  await store.run(
    `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [namespace, key, stored, clock.now()]
  );
};

/**
 * Deletes one key of a namespace.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} namespace - The namespace
 * @param {string} key - The key
 * @returns {Promise<boolean>} Whether the key existed
 */
const deleteKey = async ({ store }, namespace, key) => {
  const result = await store.run(
    'DELETE FROM kv WHERE namespace = ? AND key = ?',
    [namespace, key]
  );

  return result.changes > 0;
};

/**
 * Lists the keys of a namespace, sorted.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} namespace - The namespace
 * @returns {Promise<string[]>} The keys
 */
const keys = async ({ store }, namespace) => {
  const rows = await store.all(
    'SELECT key FROM kv WHERE namespace = ? ORDER BY key',
    [namespace]
  );

  return rows.map(row => /** @type {string} */ (row.key));
};

/**
 * Deletes the entries of a namespace not written since `before`, for maps
 * that grow with every message.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} namespace - The namespace
 * @param {number} before - The cut-off, in ms since the epoch
 * @returns {Promise<number>} How many entries were deleted
 */
const prune = async ({ store }, namespace, before) => {
  const result = await store.run(
    'DELETE FROM kv WHERE namespace = ? AND updated_at < ?',
    [namespace, before]
  );

  return result.changes;
};

/**
 * Deletes every entry of a namespace.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} namespace - The namespace
 * @returns {Promise<number>} How many entries were deleted
 */
const clear = async ({ store }, namespace) => {
  const result = await store.run('DELETE FROM kv WHERE namespace = ?', [
    namespace,
  ]);

  return result.changes;
};

/**
 * Generic namespaced key/value store in the shared database, so state such
 * as the WhatsApp session follows the leader on failover. `encrypt: true`
 * seals the value with the master key (bound to namespace and key).
 *
 * @param {ServiceDeps} deps - The store, the master key and the clock
 * @returns The kv service
 */
export const createKvService = deps => ({
  ...bindOperations(deps, {
    get: getValue,
    delete: deleteKey,
    keys,
    prune,
    clear,
  }),

  /**
   * Writes a value, sealed with the master key when asked.
   *
   * @param {string} namespace - The namespace
   * @param {string} key - The key
   * @param {unknown} value - A JSON-serializable value
   * @param {{ encrypt?: boolean }} [options] - Whether to seal the value
   * @returns {Promise<void>}
   */
  set: (namespace, key, value, options = {}) =>
    setValue(deps, { namespace, key, value, encrypt: options.encrypt }),
});
