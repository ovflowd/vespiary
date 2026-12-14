import { clampLimit, fromJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */
/** @import { VespiaryEvent } from '../core/events.js' */

/**
 * @param {any} row
 * @returns {VespiaryEvent}
 */
export function toEvent(row) {
  return {
    id: Number(row.id),
    at: Number(row.at),
    type: row.type,
    nodeId: row.node_id,
    subjectKind: row.subject_kind ?? null,
    subjectId: row.subject_id ?? null,
    data: fromJson(row.data, {}),
  };
}

/** @param {ServiceDeps} deps */
export function createEventsLogService({ store, events, tx, nodeId, log }) {
  return {
    /**
     * Persists an event and emits it on the bus (after commit when called inside a transaction).
     * @param {string} type
     * @param {{ subject?: { kind: string, id: string } | null, data?: Record<string, unknown> }} [options]
     */
    append(type, options = {}) {
      return tx.append(type, options.subject ?? null, options.data ?? {});
    },

    /**
     * Events with id > `after`, oldest first.
     * @param {{ after?: number, limit?: number, types?: string[], subjectKind?: string, subjectId?: string }} [query]
     * @returns {Promise<VespiaryEvent[]>}
     */
    async list(query = {}) {
      /** @type {string[]} */
      const where = ["id > ?"];
      /** @type {(string | number)[]} */
      const params = [query.after ?? 0];
      if (query.subjectKind) {
        where.push("subject_kind = ?");
        params.push(query.subjectKind);
      }
      if (query.subjectId) {
        where.push("subject_id = ?");
        params.push(query.subjectId);
      }
      if (query.types?.length) {
        const exact = query.types.filter((type) => !type.endsWith(".") && !type.endsWith(".*"));
        const prefixes = query.types.filter((type) => type.endsWith(".") || type.endsWith(".*"));
        const clauses = [...exact.map(() => "type = ?"), ...prefixes.map(() => "type LIKE ?")];
        where.push(`(${clauses.join(" OR ")})`);
        params.push(...exact, ...prefixes.map((prefix) => `${prefix.replace(/\*$/, "").replace(/[%_]/g, "")}%`));
      }
      params.push(clampLimit(query.limit, 500, 5000));
      const rows = await store.all(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY id ASC LIMIT ?`, params);
      return rows.map(toEvent);
    },

    /**
     * Most recent events first.
     * @param {{ limit?: number, before?: number, types?: string[] }} [query]
     */
    async recent(query = {}) {
      /** @type {(string | number)[]} */
      const params = [];
      let where = "1 = 1";
      if (query.before) {
        where += " AND id < ?";
        params.push(query.before);
      }
      if (query.types?.length) {
        where += ` AND type IN (${query.types.map(() => "?").join(", ")})`;
        params.push(...query.types);
      }
      params.push(clampLimit(query.limit, 50, 1000));
      const rows = await store.all(`SELECT * FROM events WHERE ${where} ORDER BY id DESC LIMIT ?`, params);
      return rows.map(toEvent);
    },

    /**
     * @param {string} type
     * @param {{ subjectId?: string }} [filter]
     * @returns {Promise<VespiaryEvent | null>}
     */
    async latest(type, filter = {}) {
      const [sql, params] = filter.subjectId
        ? ["SELECT * FROM events WHERE type = ? AND subject_id = ? ORDER BY id DESC LIMIT 1", [type, filter.subjectId]]
        : ["SELECT * FROM events WHERE type = ? ORDER BY id DESC LIMIT 1", [type]];
      const row = await store.get(sql, params);
      return row ? toEvent(row) : null;
    },

    async maxId() {
      const row = await store.get("SELECT MAX(id) AS id FROM events");
      return Number(row?.id ?? 0);
    },

    /** @param {number} olderThan  ms timestamp */
    async prune(olderThan) {
      const result = await store.run("DELETE FROM events WHERE at < ?", [olderThan]);
      return result.changes;
    },

    /**
     * Cluster members share one events table: poll it for rows written by other nodes and re-emit them on the local
     * bus (flagged `remote`), so SSE clients and modules here see the whole cluster.
     * @param {{ intervalMs?: number }} [options]
     * @returns {() => void} stop
     */
    startRemoteTail(options = {}) {
      const intervalMs = options.intervalMs ?? 1000;
      let last = -1;
      let busy = false;
      let stopped = false;
      const tick = async () => {
        if (busy || stopped) return;
        busy = true;
        try {
          if (last < 0) {
            const row = await store.get("SELECT MAX(id) AS id FROM events");
            last = Number(row?.id ?? 0);
            return;
          }
          const rows = await store.all("SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 1000", [last]);
          for (const row of rows) {
            const event = toEvent(row);
            last = Math.max(last, event.id);
            if (event.nodeId !== nodeId) events.emit(event.type, { ...event, remote: true });
          }
        } catch (error) {
          log.warn({ err: error }, "event tail failed");
        } finally {
          busy = false;
        }
      };
      const timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref();
      void tick();
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    },
  };
}

/** @typedef {ReturnType<typeof createEventsLogService>} EventsLogService */
