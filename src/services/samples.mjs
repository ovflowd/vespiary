import { z } from 'zod';

import { isPlainObject } from '#config/plain-object.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, num, toJson } from '#store/columns.mjs';
import {
  deleteInSteps,
  inProjects,
  sqlList,
  whereClause,
} from '#store/sql.mjs';

import {
  MAX_SAMPLE_LIMIT,
  SAMPLE_LIMIT,
  SAMPLES_PER_WRITE,
} from './constants.mjs';
import { clampLimit } from './pagination.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Sample, SamplesService, ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

const resource = z.number().nonnegative().nullable();
const measurement = z
  .union([resource, z.literal('max').transform(() => null)])
  .optional();
const sampleData = z.looseObject({
  memoryMax: measurement,
  tasksMax: measurement,
  tasks: measurement,
  processes: measurement,
  memoryBytes: measurement,
});

/**
 * What `resource` accepts, without zod: a chart reads hundreds of rows with
 * several of these each, and parsing them cost more than reading them.
 *
 * @param {unknown} value - One stored reading
 * @returns {number | null} It, or null when unusable
 */
const reading = value =>
  typeof value === 'number' && value >= 0 && value < Infinity ? value : null;

/** @param {unknown} value - Stored measurements
 * @returns {Record<string, unknown>} The data with unusable readings set to
 * unknown */
const normalized = value => {
  const data = isPlainObject(value) ? { ...value } : {};
  for (const key of MEASURED) {
    if (Object.hasOwn(data, key)) {
      data[key] = reading(data[key]);
    }
  }
  return data;
};

const MEASURED = Object.keys(sampleData.shape);

export const sampleSchema = z.strictObject({
  subjectKind: z.enum(['node', 'job', 'orchestrator']),
  subjectId: z.string().min(1),
  nodeId: z.string().min(1).optional(),
  at: z.number().int().optional(),
  cpuPct: z.number().min(0).nullable().optional(),
  rssBytes: z.number().int().min(0).nullable().optional(),
  diskBytes: z.number().int().min(0).nullable().optional(),
  data: sampleData.default({}),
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
  cpuPct: reading(num(row.cpu_pct)),
  rssBytes: reading(num(row.rss_bytes)),
  diskBytes: reading(num(row.disk_bytes)),
  data: normalized(fromJson(row.data, {})),
});

/**
 * The column values of one new sample.
 *
 * @param {Pick<ServiceDeps, 'clock' | 'nodeId'>} deps - The clock and this
 * node's id
 * @param {z.input<typeof sampleSchema>} input - The measurements
 * @returns {[string, ...SqlValue[]]} The row, its id first
 */
const toValues = ({ clock, nodeId }, input) => {
  const data = parseInput(sampleSchema, input, 'sample');

  return [
    newId(ID_PREFIX.sample),
    data.subjectKind,
    data.subjectId,
    data.nodeId ?? nodeId,
    data.at ?? clock.now(),
    data.cpuPct ?? null,
    data.rssBytes ?? null,
    data.diskBytes ?? null,
    toJson(data.data),
  ];
};

/**
 * Records several samples with one statement, so that they share one write to
 * the disk: one for each running job would hold up whoever saves meanwhile.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @param {z.input<typeof sampleSchema>[]} inputs - The measurements
 * @returns {Promise<string[]>} Their ids, in the same order
 */
const recordAll = async (deps, inputs) => {
  const rows = inputs.map(input => toValues(deps, input));

  for (let at = 0; at < rows.length; at += SAMPLES_PER_WRITE) {
    const some = rows.slice(at, at + SAMPLES_PER_WRITE);

    await deps.store.run(
      `INSERT INTO samples (id, subject_kind, subject_id, node_id, at, cpu_pct, rss_bytes, disk_bytes, data)
       VALUES ${some.map(row => sqlList(row)).join(', ')}`,
      some.flat()
    );
  }

  return rows.map(([id]) => id);
};

/**
 * Records one resource sample of a node, job or the orchestrator.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @param {z.input<typeof sampleSchema>} input - The measurements
 * @returns {Promise<string>} The sample's id
 */
const record = async (deps, input) => {
  const [id = ''] = await recordAll(deps, [input]);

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

/** Latest measurement on the current lease, scoped before reading job details.
 * @param {ServiceDeps} deps - Primary
 * @param {readonly string[]|null} projects - Visible projects
 * @param {number} since - Oldest current reading
 * @returns {Promise<{ id: any, title: any, provider: any, leaseNode: any,
 * startedAt: number | null, current: number | null, estimate: number | null,
 * paused: boolean, held: boolean }[]>} Memory use of each running job. */
async function runningMemory({ store, clock }, projects, since) {
  const now = clock.now();
  const { where, params } = whereClause([
    ["j.state='running' AND j.lease_expires_at > ?", now],
    inProjects('j.project_id', projects),
  ]);
  const rows = await store.all(
    `SELECT j.id,j.title,j.provider,j.lease_node,j.started_at,s.rss_bytes,s.data
     FROM jobs j LEFT JOIN samples s ON s.id=(
       SELECT m.id FROM samples m WHERE m.subject_kind='job' AND m.subject_id=j.id
       AND m.node_id=j.lease_node AND m.at>=j.started_at AND m.at BETWEEN ? AND ?
       ORDER BY m.at DESC,m.id DESC LIMIT 1
     ) ${where} ORDER BY j.started_at,j.id`,
    [since, now, ...params]
  );
  return rows.map(row => {
    const data = fromJson(row.data, {});
    return {
      id: row.id,
      title: row.title,
      provider: row.provider,
      leaseNode: row.lease_node,
      startedAt: num(row.started_at),
      current: num(row.rss_bytes),
      estimate: reading(data.memoryEstimate),
      paused: data.pausedForMemory === true,
      held: data.heldByMemoryLimit === true,
    };
  });
}

/**
 * Deletes samples taken before a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} olderThan - The cut-off, in ms since the epoch
 * @returns {Promise<number>} How many samples were deleted
 */
const prune = async ({ store }, olderThan) =>
  deleteInSteps(store, 'samples', ['at < ?', olderThan]);

/**
 * CPU, memory and disk samples for the dashboard's charts.
 *
 * @param {ServiceDeps} deps - The store, clock and this node's id
 * @returns {BoundOperations<{ record: typeof record, recordAll: typeof
 * recordAll, list: typeof list, prune: typeof prune, runningMemory: typeof
 * runningMemory }>} The sample operations.
 */
export const createSamplesService = deps =>
  bindOperations(deps, { record, recordAll, list, prune, runningMemory });
