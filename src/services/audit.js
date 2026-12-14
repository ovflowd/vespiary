import { ID_PREFIX, newId } from "../core/ids.js";
import { redactDeep } from "../core/logger.js";
import { clampLimit, fromJson, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

/**
 * @typedef {object} AuditEntry
 * @property {string} id
 * @property {number} at
 * @property {string} actor
 * @property {string} via
 * @property {string} action
 * @property {string | null} target
 * @property {Record<string, unknown>} data
 */

/** @param {ServiceDeps} deps */
export function createAuditService({ store, clock }) {
  return {
    /**
     * `data` passes through the redactor: anything under a key that looks like a credential is masked.
     * @param {{ actor: string, via: string, action: string, target?: string | null, data?: unknown }} entry
     * @returns {Promise<string>}
     */
    async record(entry) {
      const id = newId(ID_PREFIX.audit);
      await store.run("INSERT INTO audit (id, at, actor, via, action, target, data) VALUES (?, ?, ?, ?, ?, ?, ?)", [
        id,
        clock.now(),
        entry.actor,
        entry.via,
        entry.action,
        entry.target ?? null,
        toJson(redactDeep(entry.data ?? {})),
      ]);
      return id;
    },

    /**
     * Newest first.
     * @param {{ limit?: number, before?: string, action?: string, actor?: string }} [query]
     * @returns {Promise<AuditEntry[]>}
     */
    async list(query = {}) {
      /** @type {string[]} */
      const where = [];
      /** @type {(string | number)[]} */
      const params = [];
      if (query.before) {
        where.push("id < ?");
        params.push(query.before);
      }
      if (query.action) {
        where.push("action = ?");
        params.push(query.action);
      }
      if (query.actor) {
        where.push("actor = ?");
        params.push(query.actor);
      }
      params.push(clampLimit(query.limit, 100, 1000));
      const rows = await store.all(
        `SELECT * FROM audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
        params,
      );
      return rows.map((row) => ({
        id: row.id,
        at: Number(row.at),
        actor: row.actor,
        via: row.via,
        action: row.action,
        target: row.target ?? null,
        data: fromJson(row.data, {}),
      }));
    },

    /** @param {number} olderThan */
    async prune(olderThan) {
      const result = await store.run("DELETE FROM audit WHERE at < ?", [olderThan]);
      return result.changes;
    },
  };
}

/** @typedef {ReturnType<typeof createAuditService>} AuditService */
