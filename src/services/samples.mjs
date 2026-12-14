import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';

import { MAX_SAMPLE_LIMIT, SAMPLE_LIMIT } from './constants.mjs';
import {
  bindOperations,
  clampLimit,
  fromJson,
  num,
  parseInput,
  toJson,
} from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Sample, SamplesService, ServiceDeps } from './types.d.ts' */

export const sampleSchema = z.strictObject({
  subjectKind: z.enum(['node', 'job', 'orchestrator']),
  subjectId: z.string().min(1),
  nodeId: z.string().min(1).optional(),
  at: z.number().int().optional(),
  cpuPct: z.number().min(0).nullable().optional(),
  rssBytes: z.number().int().min(0).nullable().optional(),
  diskBytes: z.number().int().min(0).nullable().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});

/**
 * Maps a `samples` row.
 *
 * @param {Row} row - The row
 * @returns {Sample} The sample
 */
const toSample = row => ({
  id: row.id,
  subjectKind: row.subject_kind,
  subjectId: row.subject_id,
  nodeId: row.node_id,
  at: Number(row.at),
  cpuPct: num(row.cpu_pct),
  rssBytes: num(row.rss_bytes),
  diskBytes: num(row.disk_bytes),
  data: fromJson(row.data, {}),
});

/**
 * Records one resource sample of a node, job or the orchestrator.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @param {z.input<typeof sampleSchema>} input - The measurements
 * @returns {Promise<string>} The sample's id
 */
const record = async ({ store, clock, nodeId }, input) => {
  const data = parseInput(sampleSchema, input, 'sample');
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
    ]
  );

  return id;
};

/**
 * The most recent samples of one subject, oldest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ subjectKind: Sample['subjectKind'], subjectId: string,
 * since?: number, limit?: number }} query - The subject, a start time and
 * how many samples at most
 * @returns {Promise<Sample[]>} The samples
 */
const list = async ({ store }, query) => {
  const rows = await store.all(
    `SELECT * FROM (SELECT * FROM samples WHERE subject_kind = ? AND subject_id = ? AND at >= ?
       ORDER BY at DESC LIMIT ?) recent ORDER BY at ASC`,
    [
      query.subjectKind,
      query.subjectId,
      query.since ?? 0,
      clampLimit(query.limit, SAMPLE_LIMIT, MAX_SAMPLE_LIMIT),
    ]
  );

  return rows.map(toSample);
};

/**
 * Deletes samples taken before a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} olderThan - The cut-off, in ms since the epoch
 * @returns {Promise<number>} How many samples were deleted
 */
const prune = async ({ store }, olderThan) => {
  const result = await store.run('DELETE FROM samples WHERE at < ?', [
    olderThan,
  ]);

  return result.changes;
};

/**
 * CPU, memory and disk samples for the dashboard's charts.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @returns The samples service
 */
export const createSamplesService = deps =>
  bindOperations(deps, { record, list, prune });
