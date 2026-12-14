/** @import { ServiceDeps } from './shared.js' */

const SEALED = "sealed:";

/**
 * @param {string} namespace
 * @param {string} key
 */
const aad = (namespace, key) => `kv:${namespace}:${key}`;

/**
 * Generic namespaced key/value store in the shared database, so state such as the WhatsApp session follows the
 * leader on failover. `encrypt: true` seals the value with the master key (bound to namespace and key).
 * @param {ServiceDeps} deps
 */
export function createKvService({ store, secrets, clock }) {
  /**
   * @param {string} namespace
   * @param {string} key
   * @param {string} stored
   */
  const decode = (namespace, key, stored) =>
    JSON.parse(
      stored.startsWith(SEALED)
        ? secrets.openString(stored.slice(SEALED.length), aad(namespace, key)).toString("utf8")
        : stored,
    );

  return {
    /**
     * @param {string} namespace
     * @param {string} key
     * @returns {Promise<any>} undefined when missing
     */
    async get(namespace, key) {
      const row = await store.get("SELECT value FROM kv WHERE namespace = ? AND key = ?", [namespace, key]);
      return row ? decode(namespace, key, row.value) : undefined;
    },

    /**
     * @param {string} namespace
     * @param {string} key
     * @param {unknown} value  JSON-serializable
     * @param {{ encrypt?: boolean }} [options]
     */
    async set(namespace, key, value, options = {}) {
      const json = JSON.stringify(value ?? null);
      const stored = options.encrypt ? `${SEALED}${secrets.sealToString(json, aad(namespace, key))}` : json;
      await store.run(
        `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [namespace, key, stored, clock.now()],
      );
    },

    /**
     * @param {string} namespace
     * @param {string} key
     */
    async delete(namespace, key) {
      const result = await store.run("DELETE FROM kv WHERE namespace = ? AND key = ?", [namespace, key]);
      return result.changes > 0;
    },

    /**
     * @param {string} namespace
     * @returns {Promise<string[]>}
     */
    async keys(namespace) {
      const rows = await store.all("SELECT key FROM kv WHERE namespace = ? ORDER BY key", [namespace]);
      return rows.map((row) => /** @type {string} */ (row.key));
    },

    /**
     * Deletes the entries of a namespace not written since `before`, for maps that grow with every message.
     * @param {string} namespace
     * @param {number} before
     */
    async prune(namespace, before) {
      const result = await store.run("DELETE FROM kv WHERE namespace = ? AND updated_at < ?", [namespace, before]);
      return result.changes;
    },

    /** @param {string} namespace */
    async clear(namespace) {
      const result = await store.run("DELETE FROM kv WHERE namespace = ?", [namespace]);
      return result.changes;
    },
  };
}

/** @typedef {ReturnType<typeof createKvService>} KvService */
