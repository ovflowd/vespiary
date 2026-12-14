import { z } from "zod";

import { conflict, notFound } from "../core/errors.js";
import { ACTIVE_STATES_SQL } from "./job-model.js";
import { fromFlag, fromJson, parseInput, toFlag, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

/**
 * @typedef {object} NodeInfo
 * @property {string} id
 * @property {string} name
 * @property {string | null} address
 * @property {'standalone' | 'member' | 'satellite'} role
 * @property {string[]} labels
 * @property {number | null} capacity
 * @property {boolean} draining
 * @property {string} version
 * @property {number} startedAt
 * @property {number} lastSeenAt
 * @property {Record<string, unknown>} stats
 */

export const registerNodeSchema = z.strictObject({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(64),
  address: z.string().min(1).max(500).nullable().optional(),
  role: z.enum(["standalone", "member", "satellite"]),
  labels: z.array(z.string().min(1).max(64)).max(32).default([]),
  capacity: z.number().int().min(0).nullable().optional(),
  version: z.string().min(1).max(64),
});

/**
 * @param {any} row
 * @returns {NodeInfo}
 */
function toNode(row) {
  return {
    id: row.id,
    name: row.name,
    address: row.address ?? null,
    role: row.role,
    labels: fromJson(row.labels, []),
    capacity: row.capacity === null || row.capacity === undefined ? null : Number(row.capacity),
    draining: fromFlag(row.draining),
    version: row.version,
    startedAt: Number(row.started_at),
    lastSeenAt: Number(row.last_seen_at),
    stats: fromJson(row.stats, {}),
  };
}

/** @param {ServiceDeps} deps */
export function createNodesService({ store, tx, clock }) {
  /**
   * @param {string} id
   * @returns {Promise<NodeInfo>}
   */
  const get = async (id) => {
    const row = await store.get("SELECT * FROM nodes WHERE id = ?", [id]);
    if (!row) throw notFound(`node ${id} not found`);
    return toNode(row);
  };

  const service = {
    get,

    /** @returns {Promise<NodeInfo[]>} */
    async list() {
      const rows = await store.all("SELECT * FROM nodes ORDER BY name, id");
      return rows.map(toNode);
    },

    /**
     * How many jobs each node holds (leased or running), by node id; a node holding none is left out.
     * @returns {Promise<Map<string, number>>}
     */
    async held() {
      const rows = await store.all(
        `SELECT lease_node, COUNT(*) AS n FROM jobs WHERE lease_node IS NOT NULL AND state IN ${ACTIVE_STATES_SQL}
         GROUP BY lease_node`,
      );
      return new Map(rows.map((row) => [String(row.lease_node), Number(row.n)]));
    },

    /**
     * Upsert on (re)start. Keeps the draining flag across restarts; emits node.joined the first time.
     * @param {z.input<typeof registerNodeSchema>} input
     * @returns {Promise<NodeInfo>}
     */
    async register(input) {
      const data = parseInput(registerNodeSchema, input, "node");
      await tx.run(async () => {
        const now = clock.now();
        const existing = await store.get("SELECT id FROM nodes WHERE id = ?", [data.id]);
        if (existing) {
          await store.run(
            `UPDATE nodes SET name = ?, address = ?, role = ?, labels = ?, capacity = ?, version = ?, started_at = ?,
               last_seen_at = ? WHERE id = ?`,
            [
              data.name,
              data.address ?? null,
              data.role,
              toJson(data.labels),
              data.capacity ?? null,
              data.version,
              now,
              now,
              data.id,
            ],
          );
        } else {
          await store.run(
            `INSERT INTO nodes (id, name, address, role, labels, capacity, draining, version, started_at, last_seen_at,
               stats) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, '{}')`,
            [
              data.id,
              data.name,
              data.address ?? null,
              data.role,
              toJson(data.labels),
              data.capacity ?? null,
              data.version,
              now,
              now,
            ],
          );
          await tx.append(
            "node.joined",
            { kind: "node", id: data.id },
            { nodeId: data.id, name: data.name, role: data.role },
          );
        }
      });
      return get(data.id);
    },

    /**
     * @param {string} id
     * @param {{ stats?: Record<string, unknown> }} [update]
     */
    async heartbeat(id, update = {}) {
      const [sql, params] =
        update.stats === undefined
          ? ["UPDATE nodes SET last_seen_at = ? WHERE id = ?", [clock.now(), id]]
          : ["UPDATE nodes SET last_seen_at = ?, stats = ? WHERE id = ?", [clock.now(), toJson(update.stats), id]];
      const result = await store.run(sql, params);
      if (result.changes === 0) throw notFound(`node ${id} not found`);
    },

    /**
     * @param {string} id
     * @param {boolean} draining
     * @param {{ by: string }} actor
     * @returns {Promise<NodeInfo>}
     */
    async setDraining(id, draining, actor) {
      await tx.run(async () => {
        const node = await get(id);
        await store.run("UPDATE nodes SET draining = ? WHERE id = ?", [toFlag(draining), id]);
        if (node.draining !== draining) {
          await tx.append("node.draining", { kind: "node", id }, { nodeId: id, draining, by: actor.by });
        }
      });
      return get(id);
    },

    /**
     * Forgets a node. Refuses while it still holds leased/running jobs (drain it or let reclaim requeue them first).
     * @param {string} id
     * @param {{ by: string }} actor
     */
    async remove(id, actor) {
      await tx.run(async () => {
        const node = await get(id);
        const active = await store.get(
          `SELECT COUNT(*) AS n FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}`,
          [id],
        );
        if (Number(active?.n) > 0) throw conflict(`node ${node.name} still holds ${active?.n} job(s)`);
        await store.run("DELETE FROM nodes WHERE id = ?", [id]);
        await tx.append("node.left", { kind: "node", id }, { nodeId: id, name: node.name, by: actor.by });
      });
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createNodesService>} NodesService */
