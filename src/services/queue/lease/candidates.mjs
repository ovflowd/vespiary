import { GPU_LABEL } from '#config/constants.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';
import { toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  ACTIVE_STATES_SQL,
  LEASE_CANDIDATES,
  NO_OPEN_WAIT,
} from '../../constants.mjs';
import { PLACE } from '../lease-turns.mjs';

/** @import { Row, SqlValue, StoreDriver } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../../types.d.ts' */

/**
 * Every label the job needs is one of the node's (bound as a JSON array).
 *
 * @type {Record<StoreDriver, string>}
 */
export const LABELS_FIT = {
  sqlite:
    'NOT EXISTS (SELECT 1 FROM json_each(jobs.labels) WHERE value NOT IN (SELECT value FROM json_each(?)))',
  postgres: 'labels <@ ?::jsonb',
};

/**
 * Whether a job carries the GPU label (bound once, as a JSON array holding
 * the label).
 *
 * @type {Record<StoreDriver, string>}
 */
const HAS_GPU_LABEL = {
  sqlite:
    'EXISTS (SELECT 1 FROM json_each(jobs.labels) WHERE value IN (SELECT value FROM json_each(?)))',
  postgres: 'labels @> ?::jsonb',
};

/**
 * Holds a job while its account waits for a usage limit to reset: every
 * enabled account of its provider (a provider without accounts runs on the
 * CLI's own login). Individual pins are checked before claiming.
 */
const NOT_LIMITED = `jobs.provider NOT IN (
         SELECT provider FROM accounts WHERE enabled = 1
         GROUP BY provider HAVING MIN(COALESCE(cooldown_until, 0)) > ?)`;

/**
 * Whether a node already runs as many GPU jobs as it has room for. They share
 * its GPUs, which Docker does not split between containers.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<boolean>} True when no other GPU job may start
 */
export const gpuFull = async ({ store }, { nodeId, gpuCapacity }) => {
  if (gpuCapacity === undefined || gpuCapacity === null) {
    return false;
  }

  const active = await store.get(
    `SELECT COUNT(*) AS n FROM jobs
     WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL} AND ${HAS_GPU_LABEL[store.driver]}`,
    [nodeId, toJson([GPU_LABEL])]
  );

  return Number(active?.n) >= gpuCapacity;
};

/**
 * The first queued jobs the node can take, in scheduling order. Eligibility
 * is filtered here, not after the LIMIT, so jobs this node cannot take never
 * hide ones it can. Jobs whose accounts wait for a usage limit to reset stay
 * queued rather than fail.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @param {{ now: number, skip: string[], gpuWaits: boolean, barred: string[], routing: boolean, order: string, offset:number }} filter - The
 * current time, providers the node may not take now (its platform never
 * runs them, or they are at their limit), whether GPU jobs must wait, the
 * projects whose writing jobs it cannot run, and what goes before the
 * priority
 * @returns {Promise<Row[]>} The candidates
 */
export const findCandidates = (
  { store },
  request,
  { now, skip, gpuWaits, barred, routing, order, offset }
) => {
  /** @type {SqlValue[]} */
  const params = [
    ...(routing ? [] : [now]),
    request.nodeId,
    toJson(request.labels ?? []),
  ];
  let projectFilter = '';

  if (request.projects?.length) {
    projectFilter = `AND project_id IN ${sqlList(request.projects)}`;
    params.push(...request.projects);
  }

  // Projects whose clone on this node is damaged.
  if (request.heldProjects?.length) {
    projectFilter += ` AND project_id NOT IN ${sqlList(request.heldProjects)}`;
    params.push(...request.heldProjects);
  }

  // A satellite never gets a file project's job: pulling its snapshot needs
  // the remote's credential, which only nodes with the store can read.
  let fileFilter = '';
  if (request.noFileProjects) {
    fileFilter = `AND project_id NOT IN (SELECT id FROM projects WHERE source_kind IN ${sqlList(FILE_REMOTE_KINDS)})`;
    params.push(...FILE_REMOTE_KINDS);
  }

  let barredFilter = '';
  if (barred.length > 0) {
    barredFilter = `AND (mode <> 'rw' OR project_id NOT IN ${sqlList(barred)})`;
    params.push(...barred);
  }

  let providerFilter = '';
  if (skip.length > 0) {
    providerFilter = `AND provider NOT IN ${sqlList(skip)}`;
    params.push(...skip);
  }

  if (!routing) {
    params.push(now);
  }

  let gpuFilter = '';
  if (gpuWaits) {
    gpuFilter = `AND NOT ${HAS_GPU_LABEL[store.driver]}`;
    params.push(toJson([GPU_LABEL]));
  }

  return store.all(
    `SELECT *, ${PLACE} AS place FROM jobs
     WHERE state = 'queued' ${routing ? '' : 'AND (available_at IS NULL OR available_at <= ?)'}
       AND NOT EXISTS (SELECT 1 FROM job_relations r LEFT JOIN jobs d ON d.id=r.related_id WHERE r.job_id=jobs.id AND r.relation='dependsOn' AND (d.id IS NULL OR d.state<>'succeeded'))
       AND followup_wait_for IS NULL
       AND ${NO_OPEN_WAIT}
       AND (node_affinity IS NULL OR node_affinity = ?)
       AND ${LABELS_FIT[store.driver]}
       ${projectFilter}
       ${fileFilter}
       ${barredFilter}
       ${providerFilter}
       ${routing ? '' : `AND ${NOT_LIMITED}`}
       ${gpuFilter}
     ORDER BY ${order}, priority DESC, rank ASC, created_at ASC LIMIT ${LEASE_CANDIDATES} OFFSET ${offset}`,
    params
  );
};
