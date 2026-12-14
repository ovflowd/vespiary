import { z } from "zod";

import { ID_PREFIX, newId } from "../core/ids.js";
import { clampLimit, fromJson, num, parseInput, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

export const sampleSchema = z.strictObject({
  subjectKind: z.enum(["node", "job", "orchestrator"]),
  subjectId: z.string().min(1),
  nodeId: z.string().min(1).optional(),
  at: z.number().int().optional(),
  cpuPct: z.number().min(0).nullable().optional(),
  rssBytes: z.number().int().min(0).nullable().optional(),
  diskBytes: z.number().int().min(0).nullable().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});

/**
 * @typedef {object} Sample
 * @property {string} id
 * @property {'node' | 'job' | 'orchestrator'} subjectKind
 * @property {string} subjectId
 * @property {string} nodeId
 * @property {number} at
 * @property {number | null} cpuPct
 * @property {number | null} rssBytes
 * @property {number | null} diskBytes
 * @property {Record<string, unknown>} data
 */

/** @param {ServiceDeps} deps */
export function createSamplesService({ store, clock, nodeId }) {
  return {
    /**
     * @param {z.input<typeof sampleSchema>} input
     * @returns {Promise<string>}
     */
    async record(input) {
      const data = parseInput(sampleSchema, input, "sample");
      const id = newId(ID_PREFIX.sample);
      await store.run(
        `INSERT INTO samples (id, subject_kind, subject_id, node_id, at, cpu_pct, rss_bytes, disk_bytes, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          data.subjectKind,
          data.subjectId,
          data.nodeId ?? nodeId,
          data.at ?? clock.now(),
          data.cpuPct ?? null,
          data.rssBytes ?? null,
          data.diskBytes ?? null,
          toJson(data.data),
        ],
      );
      return id;
    },

    /**
     * Oldest first.
     * @param {{ subjectKind: 'node' | 'job' | 'orchestrator', subjectId: string, since?: number, limit?: number }} query
     * @returns {Promise<Sample[]>}
     */
    async list(query) {
      const rows = await store.all(
        `SELECT * FROM (SELECT * FROM samples WHERE subject_kind = ? AND subject_id = ? AND at >= ?
           ORDER BY at DESC LIMIT ?) recent ORDER BY at ASC`,
        [query.subjectKind, query.subjectId, query.since ?? 0, clampLimit(query.limit, 360, 10_000)],
      );
      return rows.map((row) => ({
        id: row.id,
        subjectKind: row.subject_kind,
        subjectId: row.subject_id,
        nodeId: row.node_id,
        at: Number(row.at),
        cpuPct: num(row.cpu_pct),
        rssBytes: num(row.rss_bytes),
        diskBytes: num(row.disk_bytes),
        data: fromJson(row.data, {}),
      }));
    },

    /** @param {number} olderThan */
    async prune(olderThan) {
      const result = await store.run("DELETE FROM samples WHERE at < ?", [olderThan]);
      return result.changes;
    },
  };
}

/** @typedef {ReturnType<typeof createSamplesService>} SamplesService */
