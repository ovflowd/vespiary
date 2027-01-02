import { bindOperations } from '#core/operations.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { KvEntry, KvService, ServiceDeps, BoundOperations } from './types.d.ts' */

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
 * Parses a stored value, opening it when sealed.
 *
 * @param {ServiceDeps['secrets']} secrets - The master key
 * @param {string} stored - The value as stored
 * @param {string} bound - The additional data it is bound to
 * @returns {any} The value
 */
const openValue = (secrets, stored, bound) =>
  JSON.parse(
    stored.startsWith(SEALED)
      ? secrets.openString(stored.slice(SEALED.length), bound).toString('utf8')
      : stored
  );

/**
 * Opens one stored row, for a check of the master key against it.
 *
 * @param {ServiceDeps['secrets']} secrets - The master key
 * @param {Row} row - A `kv` row, with its namespace, key and value
 * @returns {any} The value
 */
export const openRow = (secrets, { namespace, key, value }) =>
  openValue(secrets, value, aad(namespace, key));

/**
 * Reads a value from the store, opening it when sealed.
 *
 * @param {ServiceDeps} deps - The store and the master key
 * @param {string} namespace - The namespace
 * @param {string} key - The key
 * @param {{ lock?: boolean }} [options] - Lock the row inside a transaction
 * @returns {Promise<any>} The value, or undefined when missing
 */
export const getValue = async ({ store, secrets }, namespace, key, options) => {
  const row = await store.get(
    `SELECT value FROM kv WHERE namespace = ? AND key = ?${options?.lock ? forUpdate(store) : ''}`,
    [namespace, key]
  );

  return row && openValue(secrets, row.value, aad(namespace, key));
};

/**
 * Reads several values of a namespace with one query.
 *
 * @param {ServiceDeps} deps - The store and the master key
 * @param {string} namespace - The namespace
 * @param {string[]} keys - The keys
 * @returns {Promise<Map<string, any>>} The values by key, without missing ones
 */
export const getValues = async ({ store, secrets }, namespace, keys) => {
  if (!keys.length) {
    return new Map();
  }

  const rows = await store.all(
    `SELECT key, value FROM kv WHERE namespace = ? AND key IN ${sqlList(keys)}`,
    [namespace, ...keys]
  );

  return new Map(
    rows.map(({ key, value }) => [
      key,
      openValue(secrets, value, aad(namespace, key)),
    ])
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
 * Writes a plain value only if the key still holds what the caller read, so
 * processes sharing the store never write back state another one changed or
 * deleted meanwhile. `expected` undefined means the key must be missing;
 * `value` undefined deletes it.
 *
 * @param {ServiceDeps} deps - The store and the clock
 * @param {{ namespace: string, key: string, expected: unknown, value: unknown }}
 * change - Where, what it must hold and what to write
 * @returns {Promise<boolean>} Whether it was written
 */
export const compareAndSet = async (
  { store, clock },
  { namespace, key, expected, value }
) => {
  if (expected === undefined) {
    const result = await store.run(
      `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (namespace, key) DO NOTHING`,
      [namespace, key, JSON.stringify(value ?? null), clock.now()]
    );

    return result.changes > 0;
  }

  // Values are compared as stored: a value read back and written again
  // serializes the same, as nothing here reorders keys.
  const previous = JSON.stringify(expected);

  if (value === undefined) {
    const deleted = await store.run(
      'DELETE FROM kv WHERE namespace = ? AND key = ? AND value = ?',
      [namespace, key, previous]
    );

    return deleted.changes > 0;
  }

  const updated = await store.run(
    `UPDATE kv SET value = ?, updated_at = ?
     WHERE namespace = ? AND key = ? AND value = ?`,
    [JSON.stringify(value), clock.now(), namespace, key, previous]
  );

  return updated.changes > 0;
};

/**
 * Deletes one key of a namespace.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} namespace - The namespace
 * @param {string} key - The key
 * @returns {Promise<boolean>} Whether the key existed
 */
export const deleteKey = async ({ store }, namespace, key) => {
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
export const keys = async ({ store }, namespace) => {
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
 * @returns {{ transaction: ServiceDeps['tx']['run'], set: (namespace: string,
 * key: string, value: unknown, options?: { encrypt?: boolean }) =>
 * Promise<void>, compareAndSet: (namespace: string, key: string, expected:
 * unknown, value: unknown) => Promise<boolean> } & BoundOperations<{ get:
 * typeof getValue, getMany: typeof getValues, delete: typeof deleteKey,
 * keys: typeof keys, prune: typeof prune, clear: typeof clear }>} The store operations bound to these
 * dependencies.
 */
export const createKvService = deps => ({
  /** Group related writes in one store transaction. */
  transaction: deps.tx.run.bind(deps.tx),
  ...bindOperations(deps, {
    get: getValue,
    getMany: getValues,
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

  /**
   * Writes a plain value only if the key still holds `expected` (missing
   * when undefined); `value` undefined deletes it.
   *
   * @param {string} namespace - The namespace
   * @param {string} key - The key
   * @param {unknown} expected - What the key must hold
   * @param {unknown} value - What to write
   * @returns {Promise<boolean>} Whether it was written
   */
  compareAndSet: (namespace, key, expected, value) =>
    compareAndSet(deps, { namespace, key, expected, value }),
});
