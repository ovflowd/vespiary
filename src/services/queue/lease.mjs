import { GPU_LABEL, PROVIDER_IDS } from '#config/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';

import {
  ACTIVE_STATES_SQL,
  LEASE_CANDIDATES,
  LEASE_REQUESTS,
  LEASE_TOKEN_BYTES,
  RESULT_SUMMARY_MAX,
  RESULT_TEXT_MAX,
} from '../constants.mjs';
import { completionOutcome, toLeasedJob } from '../job-model.mjs';
import { getValue, setValue } from '../kv.mjs';
import { suggestMemories } from '../memories.mjs';
import { enrollReview } from '../merge-policy.mjs';
import { runsProviderJobs } from '../nodes.mjs';
import { retainUsageLease, startUsage } from '../usage-lease.mjs';
import { fromJson, sqlList, toJson } from '../utils.mjs';
import { applyFailure, parkTarget } from './failure.mjs';
import { routeJob, recordFallback, fallbackPolicy } from './fallbacks.mjs';
import { claim, assertHolder, jobSubject, lockJob, reload } from './rows.mjs';

/** @import { Row, SqlValue, StoreDriver } from '#store/types.d.ts' */
/**
 * @import {
 *   Job,
 *   JobFailure,
 *   JobResult,
 *   LeasedJob,
 *   LeaseRequest,
 *   QueueDeps,
 * } from '../types.d.ts'
 */

/**
 * Every label the job needs is one of the node's (bound as a JSON array).
 *
 * @type {Record<StoreDriver, string>}
 */
const LABELS_FIT = {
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
 * CLI's own login), or the account it is pinned to. Binds the time twice.
 */
const NOT_LIMITED = `jobs.provider NOT IN (
         SELECT provider FROM accounts WHERE enabled = 1
         GROUP BY provider HAVING MIN(COALESCE(cooldown_until, 0)) > ?)
       AND (jobs.account_id IS NULL OR jobs.account_id NOT IN (
         SELECT id FROM accounts WHERE cooldown_until > ?))`;

/**
 * The job an earlier request with the same id leased, when the node still
 * holds it: a request repeated because its response was lost gets that job.
 *
 * @param {QueueDeps} deps - The store and master key
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<Row | undefined>} The job's row, if it is still leased
 */
const replayedLease = async (deps, { nodeId, requestId }) => {
  if (!requestId) {
    return undefined;
  }

  const last = await getValue(deps, LEASE_REQUESTS, nodeId);

  if (last?.requestId !== requestId) {
    return undefined;
  }

  return deps.store.get(
    "SELECT * FROM jobs WHERE id = ? AND lease_node = ? AND state = 'leased'",
    [last.jobId, nodeId]
  );
};

/**
 * What leasing needs of the node's row: whether it drains, its capabilities
 * and its platform. Undefined for a node that never registered.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} nodeId - The node
 * @returns {Promise<Row | undefined>} The row
 */
const nodeRow = ({ store }, nodeId) =>
  store.get('SELECT draining, capabilities, platform FROM nodes WHERE id = ?', [
    nodeId,
  ]);

/**
 * Whether a node may take another job: it runs agents, is not draining and is
 * below its capacity. A node without the `agents` capability never takes one,
 * whatever capacity it reports.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @param {Row | undefined} node - The node's row
 * @returns {Promise<boolean>} True when it may
 */
const hasRoom = async ({ store }, { nodeId, capacity }, node) => {
  if (node && Number(node.draining) === 1) {
    return false;
  }

  if (node && !fromJson(node.capabilities, ['agents']).includes('agents')) {
    return false;
  }

  if (capacity === undefined || capacity === null) {
    return true;
  }

  const active = await store.get(
    `SELECT COUNT(*) AS n FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}`,
    [nodeId]
  );

  return Number(active?.n) < capacity;
};

/**
 * The providers whose jobs the node's platform never runs (a Mac runs local
 * models only), whatever limits its request sent. A job on a Mac runs as the
 * daemon's user and can read the node's token, so the primary holds this
 * line, not the node, by the platform in the node's row, which a satellite's
 * join takes from its token's first join: neither such a job nor an older
 * build that sends no limits leases another provider's job there.
 *
 * @param {Row | undefined} node - The node's row
 * @returns {string[]} The providers to skip
 */
const platformSkips = node =>
  PROVIDER_IDS.filter(provider => !runsProviderJobs(node?.platform, provider));

/**
 * The providers this node already runs as many jobs of as its limit allows.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<string[]>} The providers to skip
 */
const fullProviders = async ({ store }, { nodeId, providerLimits }) => {
  const limited = Object.entries(providerLimits ?? {});
  if (limited.length === 0) {
    return [];
  }

  const rows = await store.all(
    `SELECT provider, COUNT(*) AS n FROM jobs
     WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}
       AND provider IN ${sqlList(limited.map(([provider]) => provider))}
     GROUP BY provider`,
    [nodeId, ...limited.map(([provider]) => provider)]
  );
  const active = new Map(rows.map(row => [row.provider, Number(row.n)]));

  return limited
    .filter(([provider, limit]) => (active.get(provider) ?? 0) >= limit)
    .map(([provider]) => provider);
};

/**
 * Whether a node already runs as many GPU jobs as it has room for. They share
 * its GPUs, which Docker does not split between containers.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<boolean>} True when no other GPU job may start
 */
const gpuFull = async ({ store }, { nodeId, gpuCapacity }) => {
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
 * @param {{ now: number, skip: string[], gpuWaits: boolean, routing: boolean, offset:number }} filter - The
 * current time, providers the node may not take now (its platform never
 * runs them, or they are at their limit), and whether GPU jobs must wait
 * @returns {Promise<Row[]>} The candidates
 */
const findCandidates = (
  { store },
  request,
  { now, skip, gpuWaits, routing, offset }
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

  // A satellite never gets a file project's job: pulling its snapshot needs
  // the remote's credential, which only nodes with the store can read.
  let fileFilter = '';
  if (request.noFileProjects) {
    fileFilter = `AND project_id NOT IN (SELECT id FROM projects WHERE source_kind IN ${sqlList(FILE_REMOTE_KINDS)})`;
    params.push(...FILE_REMOTE_KINDS);
  }

  let providerFilter = '';
  if (skip.length > 0) {
    providerFilter = `AND provider NOT IN ${sqlList(skip)}`;
    params.push(...skip);
  }

  if (!routing) {
    params.push(now, now);
  }

  let gpuFilter = '';
  if (gpuWaits) {
    gpuFilter = `AND NOT ${HAS_GPU_LABEL[store.driver]}`;
    params.push(toJson([GPU_LABEL]));
  }

  return store.all(
    `SELECT * FROM jobs
     WHERE state = 'queued' ${routing ? '' : 'AND (available_at IS NULL OR available_at <= ?)'}
       AND (node_affinity IS NULL OR node_affinity = ?)
       AND ${LABELS_FIT[store.driver]}
       ${projectFilter}
       ${fileFilter}
       ${providerFilter}
       ${routing ? '' : `AND ${NOT_LIMITED}`}
       ${gpuFilter}
     ORDER BY priority DESC, rank ASC, created_at ASC LIMIT ${LEASE_CANDIDATES} OFFSET ${offset}`,
    params
  );
};

/**
 * Claim in queue order, paging past unavailable targets without starving later jobs.
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{now:number,skip:string[],gpuWaits:boolean}} filter - Capacity and time
 * @returns {Promise<Row|undefined>} Claimed job
 */
const claimFirst = async (deps, request, filter) => {
  const { now, skip } = filter;
  const policy = await fallbackPolicy(deps, request);
  const routing = policy && { ...policy, skip, now };
  const token = randomToken(LEASE_TOKEN_BYTES);
  const lease = { nodeId: request.nodeId, token, now };

  for (let offset = 0; ; offset += LEASE_CANDIDATES) {
    const candidates = await findCandidates(deps, request, {
      ...filter,
      skip: skip.filter(id => !policy?.reasons.has(id)),
      routing: Boolean(policy),
      offset,
    });
    for (const candidate of candidates) {
      const decision = await routeJob(deps, candidate, request.nodeId, routing);
      if (decision === null) {
        continue;
      }
      if (decision && 'park' in decision) {
        const removed = await parkTarget(deps, candidate, decision.park);
        offset -= removed;
        continue;
      }
      const claimed = await claim(deps, candidate, lease);
      if (!claimed) {
        continue;
      }
      if (decision) {
        await recordFallback(deps, candidate, decision);
      }
      return candidate;
    }
    if (candidates.length < LEASE_CANDIDATES) {
      return undefined;
    }
  }
};

/**
 * Leases the best eligible job inside the caller's transaction.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<LeasedJob | null>} The leased job, or null
 */
const leaseInTx = async (deps, request) => {
  const { store, tx, clock } = deps;

  // READ COMMITTED lets two concurrent leases for one node both pass the
  // capacity count, and a retry miss the first request's record; sqlite's
  // BEGIN IMMEDIATE already serializes them.
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.lease:' || ?))",
      [request.nodeId]
    );
  }

  const replayed = await replayedLease(deps, request);

  if (replayed) {
    return toLeasedJob(replayed);
  }

  const node = await nodeRow(deps, request.nodeId);
  const room = await hasRoom(deps, request, node);

  if (!room) {
    return null;
  }

  const now = clock.now();
  const full = await fullProviders(deps, request);
  const skip = [...new Set([...platformSkips(node), ...full])];
  const gpuWaits = await gpuFull(deps, request);
  const row = await claimFirst(deps, request, { now, skip, gpuWaits });

  if (!row) {
    return null;
  }

  await tx.append('job.leased', jobSubject(row), {
    title: row.title,
    attempt: Number(row.attempts) + 1,
    maxAttempts: Number(row.max_attempts),
    jobId: row.id,
    projectId: row.project_id,
    nodeId: request.nodeId,
  });

  const leased = await store.get('SELECT * FROM jobs WHERE id = ?', [row.id]);

  if (request.requestId) {
    await setValue(deps, {
      namespace: LEASE_REQUESTS,
      key: request.nodeId,
      value: { requestId: request.requestId, jobId: row.id },
    });
  }

  return toLeasedJob(/** @type {Row} */ (leased));
};

/**
 * Atomically leases the first eligible queued job for a node. With a
 * `requestId`, a request repeated because its response was lost gets the
 * job the first one leased, as long as the node still holds it.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {LeaseRequest} request - The node, its capacity, labels and
 * projects, and the request id
 * @returns {Promise<LeasedJob | null>} The leased job, or null when nothing
 * is eligible or the node is at capacity or draining
 */
export const lease = (deps, request) =>
  deps.tx.run(() => leaseInTx(deps, request));

/**
 * Extends a lease. The caller must stop the work on `E_CONFLICT`: its token
 * no longer holds the job.
 *
 * @param {QueueDeps} deps - The store, clock and lease TTL
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @returns {Promise<{ leaseExpiresAt: number }>} The new expiry
 */
export const heartbeat = async ({ store, clock, leaseTtlMs }, id, token) => {
  const leaseExpiresAt = clock.now() + leaseTtlMs;
  const result = await store.run(
    `UPDATE jobs SET lease_expires_at = ? WHERE id = ? AND lease_token = ? AND state IN ${ACTIVE_STATES_SQL}`,
    [leaseExpiresAt, id, token]
  );

  if (result.changes === 0) {
    throw conflict(`job ${id} lease lost`);
  }

  return { leaseExpiresAt };
};

/**
 * Marks a leased job running, with its process and branch.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and lease TTL
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {{ attempt?: string, limits?: import('zod').output<typeof import('#executor/controls.mjs').launchLimits>, pid?: number | null, branch?: string | null }} [info] - The
 * agent's pid and the branch it works on
 * @returns {Promise<Job>} The job
 */
export const markRunning = async (deps, id, token, info = {}) => {
  const { store, tx, clock, leaseTtlMs } = deps;
  const { pid = null, branch = null } = info;

  await tx.run(async () => {
    const row = await lockJob(deps, id);

    assertHolder(row, token);
    await startUsage(deps, row, info.attempt);

    const now = clock.now();

    await store.run(
      `UPDATE jobs SET state = 'running', pid = ?, branch = COALESCE(?, branch), started_at = COALESCE(started_at, ?),
         lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND lease_token = ?`,
      [pid, branch, now, now + leaseTtlMs, now, id, token]
    );

    if (row.state === 'leased') {
      await tx.append('job.started', jobSubject(row), {
        jobId: id,
        projectId: row.project_id,
        title: row.title,
        nodeId: row.lease_node,
        pid,
        ...(info.limits && { limits: info.limits }),
      });
    }
  });

  return reload(deps, id);
};

/**
 * Marks a job succeeded and keeps its result.md.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {JobResult} [result] - Exit code, summary, result.md and metadata
 * to merge
 * @returns {Promise<Job>} The job
 */
export const complete = async (deps, id, token, result = {}) => {
  const { store, tx, clock } = deps;

  await tx.run(async () => {
    const row = await lockJob(deps, id);

    assertHolder(row, token);

    await startUsage(deps, row, result.attempt);
    const now = clock.now();
    const { metadata, pushError, pushSkipped } = completionOutcome(row, result);
    await enrollReview(deps, row, result, now);
    await store.run(
      `UPDATE jobs SET state = 'succeeded', exit_code = ?, result_summary = ?, error = NULL, finished_at = ?,
         updated_at = ?, lease_token = NULL, lease_expires_at = NULL, metadata = ?
       WHERE id = ? AND lease_token = ?`,
      [
        result.exitCode ?? 0,
        result.resultSummary?.slice(0, RESULT_SUMMARY_MAX) ?? null,
        now,
        now,
        toJson(metadata),
        id,
        token,
      ]
    );

    if (result.resultText) {
      await store.run(
        `INSERT INTO job_results (job_id, text, at) VALUES (?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET text = excluded.text, at = excluded.at`,
        [id, result.resultText.slice(0, RESULT_TEXT_MAX), now]
      );
    }

    await tx.append('job.succeeded', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      nodeId: row.lease_node,
      title: row.title,
      branchNotPushed: Boolean(pushError || pushSkipped),
      pushSkipped,
    });
  });

  const job = await reload(deps, id);
  const summary = result.resultText || result.resultSummary || '';
  void suggestMemories(deps, job, summary);
  return job;
};

/**
 * Records a failed attempt: requeued with backoff, parked once attempts run
 * out, or failed when not retryable.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and backoff
 * @param {string} id - The job id
 * @param {string} token - The lease token
 * @param {JobFailure} failure - What went wrong; retryable by default
 * @returns {Promise<Job>} The job
 */
export const fail = async (deps, id, token, failure) => {
  await deps.tx.run(async () => {
    const row = await lockJob(deps, id);

    assertHolder(row, token);
    await startUsage(deps, row, failure.attempt);
    await applyFailure(deps, row, {
      error: failure.error,
      retryable: failure.retryable ?? true,
      exitCode: failure.exitCode,
      modelRejected: failure.modelRejected,
      usageLimited: failure.usageLimited,
      guardToken: token,
    });
  });

  return reload(deps, id);
};

/**
 * Requeues (or parks) every leased or running job whose lease expired: its
 * node crashed or lost contact. Safe to call from every node at any time.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and backoff
 * @returns {Promise<{ requeued: string[], parked: string[] }>} The jobs
 * reclaimed, by outcome
 */
export const reclaimExpired = deps =>
  deps.tx.run(async () => {
    const skipLocked =
      deps.store.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
    const rows = await deps.store.all(
      `SELECT * FROM jobs WHERE state IN ${ACTIVE_STATES_SQL} AND lease_expires_at < ?${skipLocked}`,
      [deps.clock.now()]
    );
    /** @type {{ requeued: string[], parked: string[] }} */
    const reclaimed = { requeued: [], parked: [] };

    for (const row of rows) {
      await retainUsageLease(deps, row);
      const outcome = await applyFailure(deps, row, {
        error: `lease expired: node ${row.lease_node ?? '?'} stopped heartbeating`,
        retryable: true,
        guardToken: row.lease_token,
      });

      reclaimed[outcome === 'parked' ? 'parked' : 'requeued'].push(row.id);
    }

    return reclaimed;
  });
