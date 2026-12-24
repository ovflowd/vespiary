import { GPU_LABEL, PROVIDER_IDS } from '#config/constants.mjs';
import { notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';

import {
  ACTIVE_STATES_SQL,
  LEASE_CANDIDATES,
  LEASE_REQUESTS,
  LEASE_TOKEN_BYTES,
} from '../constants.mjs';
import { toLeasedJob } from '../job-model.mjs';
import { getValue, setValue } from '../kv.mjs';
import { runsAgents, runsProviderJobs } from '../nodes.mjs';
import { withPreviousReview } from '../review-context.mjs';
import { forUpdate, fromJson, sqlList, toJson } from '../utils.mjs';
import { parkTarget } from './failure.mjs';
import { routeJob, recordFallback, fallbackPolicy } from './fallbacks.mjs';
import { hookProjects } from './git-hooks.mjs';
import { reviewHold } from './holds.mjs';
import { freeNodes } from './job-node.mjs';
import { leaseTurns, PLACE } from './lease-turns.mjs';
import { estimateMemory } from './memory.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { recordOffer } from './node-holds.mjs';
import { parkBlocked } from './relations.mjs';
import { reviewStopped } from './review-stop.mjs';
import { claim, jobSubject } from './rows.mjs';
import { claimSignedCandidate } from './signed-candidate.mjs';

/** @import { Row, SqlValue, StoreDriver } from '#store/types.d.ts' */
/**
 * @import {
 *   LeasedJob,
 *   LeaseRequest,
 *   QueueDeps,
 * } from '../types.d.ts'
 */

/** @typedef {Awaited<ReturnType<typeof leaseTurns>>} Turns */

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
 * CLI's own login). Individual pins are checked before claiming.
 */
const NOT_LIMITED = `jobs.provider NOT IN (
         SELECT provider FROM accounts WHERE enabled = 1
         GROUP BY provider HAVING MIN(COALESCE(cooldown_until, 0)) > ?)`;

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
    `SELECT * FROM jobs WHERE id = ? AND lease_node = ? AND state = 'leased'${forUpdate(deps.store)}`,
    [last.jobId, nodeId]
  );
};

/**
 * What leasing needs of the node's row: whether it drains, its capabilities,
 * its platform and its role. Undefined for a node that never registered or was
 * removed.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} nodeId - The node
 * @returns {Promise<Row | undefined>} The row
 */
const nodeRow = ({ store }, nodeId) =>
  store.get(
    'SELECT draining, capabilities, platform, role FROM nodes WHERE id = ?',
    [nodeId]
  );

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

  if (node && !runsAgents(node)) {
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
 * @param {{ now: number, skip: string[], gpuWaits: boolean, hooked: string[], routing: boolean, offset:number }} filter - The
 * current time, providers the node may not take now (its platform never
 * runs them, or they are at their limit), whether GPU jobs must wait, and the
 * projects whose writing jobs it cannot run
 * @returns {Promise<Row[]>} The candidates
 */
const findCandidates = (
  { store },
  request,
  { now, skip, gpuWaits, hooked, routing, offset }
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

  let hookFilter = '';
  if (hooked.length > 0) {
    hookFilter = `AND (mode <> 'rw' OR project_id NOT IN ${sqlList(hooked)})`;
    params.push(...hooked);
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
       AND (node_affinity IS NULL OR node_affinity = ?)
       AND ${LABELS_FIT[store.driver]}
       ${projectFilter}
       ${fileFilter}
       ${hookFilter}
       ${providerFilter}
       ${routing ? '' : `AND ${NOT_LIMITED}`}
       ${gpuFilter}
     ORDER BY ${order}, priority DESC, rank ASC, created_at ASC LIMIT ${LEASE_CANDIDATES} OFFSET ${offset}`,
    params
  );
};

/**
 * Lock a review before checking the series decision that governs its claim.
 * @param {QueueDeps} deps - Transaction and settings
 * @param {Row} candidate - Eligible job
 * @param {{nodeId:string,paused:boolean}} scheduling - Node that asks for work, and whether the review scheduler is paused
 */
const canClaim = async (deps, candidate, { nodeId, paused }) => {
  const avoids = await avoidsNode(deps, candidate, nodeId);
  if (avoids) {
    return false;
  }
  const held = await reviewHold(deps, candidate, paused);
  if (held || candidate.kind !== 'review') {
    return !held;
  }
  const lock =
    deps.store.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
  const row = await deps.store.get(
    `SELECT id FROM jobs WHERE id = ? AND state = 'queued'${lock}`,
    [candidate.id]
  );
  if (!row) {
    return false;
  }
  const stopped = await reviewStopped(
    deps,
    candidate.kind,
    candidate.id,
    'try'
  );
  return !stopped;
};

/**
 * Estimate only when the node sent a memory offer.
 * @param {QueueDeps} deps - Queue storage
 * @param {Row} row - Routed job
 * @param {LeaseRequest['memory']} offer - Node headroom
 * @param {Map<string, number>} learned - What this lease has read already
 */
const candidateEstimate = (deps, row, offer, learned) =>
  offer ? estimateMemory(deps, row, offer, learned) : undefined;

/** @param {QueueDeps} deps - Local accounts
 * @param {LeaseRequest} request - Executing node's offer
 * @param {Row} row - Routed job
 */
const termsCheck = async (deps, request, row) => {
  const { provider, account_id: pinned } = row;
  const accountFailover = schedulingMetadata(row).accountFailover === true;
  if (request.satelliteReady) {
    return request.satelliteReady(provider, pinned, accountFailover);
  }
  // Legacy satellites cannot confirm a pin from their own store.
  if (request.noFileProjects) {
    return !pinned;
  }
  const selected = await deps.accounts.resolve(provider, {
    pinned,
    accountFailover,
  });
  return (
    !selected.reason &&
    deps.accounts.ready(provider, selected.account?.id ?? null)
  );
};

/**
 * Claim a job if its memory fits. If not, the turns say what comes next.
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{candidate:Row,target:Row,decision:Parameters<typeof recordFallback>[2]|false}} routed - Job and where it runs
 * @param {Turns} turns - What the node remembers
 * @returns {Promise<'claimed'|'next'|'hold'>} Whether to go on to the next job
 */
const claimFitting = async (deps, request, routed, turns) => {
  const { candidate, target, decision } = routed;
  const { nodeId, memory } = request;
  const estimate = await candidateEstimate(deps, target, memory, turns.learned);
  if (estimate !== undefined && estimate > (memory?.free ?? Infinity)) {
    return turns.pass(candidate, estimate) ? 'next' : 'hold';
  }
  const claimed = await claim(deps, candidate, {
    nodeId,
    token: randomToken(LEASE_TOKEN_BYTES),
    now: deps.clock.now(),
    memoryEstimate: estimate,
    memoryCeiling: memory?.ceiling,
  });
  if (!claimed) {
    return 'next';
  }
  if (decision) {
    await recordFallback(deps, candidate, decision);
  }
  return 'claimed';
};

/**
 * Claim in queue order, paging past unavailable targets without starving later jobs.
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{now:number,skip:string[],gpuWaits:boolean,hooked:string[]}} filter - Capacity and time
 * @returns {Promise<Row|undefined>} Claimed job
 */
const claimFirst = async (deps, request, filter) => {
  const { now, skip } = filter;
  const policy = await fallbackPolicy(deps, request);
  const { review } = await deps.settings.get('swarm');
  const routing = policy && { ...policy, skip, now };
  const scheduling = { nodeId: request.nodeId, paused: review.paused };

  for (let offset = 0; ; offset += LEASE_CANDIDATES) {
    const candidates = await findCandidates(deps, request, {
      ...filter,
      skip: skip.filter(id => !policy?.reasons.has(id)),
      routing: Boolean(policy),
      order: filter.turns.order,
      offset,
    });
    for (const candidate of candidates) {
      const allowed = await canClaim(deps, candidate, scheduling);
      if (!allowed) {
        continue;
      }
      const decision = await routeJob(deps, candidate, request.nodeId, routing);
      if (decision === null) {
        continue;
      }
      if (decision && 'park' in decision) {
        const removed = await parkTarget(deps, candidate, decision.park);
        offset -= removed;
        continue;
      }
      const target = decision
        ? { ...candidate, provider: decision.provider }
        : candidate;
      const ready = await termsCheck(deps, request, target);
      if (!ready) {
        continue;
      }
      const outcome = await claimFitting(
        deps,
        request,
        { candidate, target, decision },
        filter.turns
      );
      if (outcome !== 'next') {
        return outcome === 'claimed' ? candidate : undefined;
      }
    }
    if (candidates.length < LEASE_CANDIDATES) {
      return undefined;
    }
  }
};

/**
 * Notes that the leasing node writes the job's final commits itself. A job
 * leased before the update has no such note and still signs its own.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @param {Row | undefined} row - The leased job
 * @returns {Promise<Row>} The job, with the note unless a satellite runs it
 */
const noteFinalCommits = async ({ store }, request, row) => {
  const leased = /** @type {Row} */ (row);
  if (request.noFileProjects || leased.mode !== 'rw') {
    return leased;
  }
  const metadata = fromJson(leased.metadata, {});
  metadata.finalCommits = { ...metadata.finalCommits, node: request.nodeId };
  leased.metadata = toJson(metadata);
  await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    leased.metadata,
    leased.id,
  ]);
  return leased;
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
    const stopped = await reviewStopped(deps, replayed.kind, replayed.id, true);
    return stopped ? null : toLeasedJob(replayed);
  }

  await recordOffer(deps, request);
  const node = await nodeRow(deps, request.nodeId);

  // A satellite joins before it asks, so one without a row was removed after
  // its request was let in, and could neither renew nor settle a job.
  if (!node && request.noFileProjects) {
    throw notFound(`node ${request.nodeId} not found`);
  }

  const room = await hasRoom(deps, request, node);

  if (!room) {
    return null;
  }

  const now = clock.now();
  const full = await fullProviders(deps, request);
  const skip = [...new Set([...platformSkips(node), ...full])];
  const gpuWaits = await gpuFull(deps, request);
  /** @type {string[]} */
  let hooked = [];
  if (request.noGitHooks) {
    hooked = await hookProjects(deps, node?.role);
  }

  const row = await claimFirst(deps, request, { now, skip, gpuWaits, hooked });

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

  const current = await store.get('SELECT * FROM jobs WHERE id = ?', [row.id]);
  const leased = await noteFinalCommits(deps, request, current);

  if (request.requestId) {
    await setValue(deps, {
      namespace: LEASE_REQUESTS,
      key: request.nodeId,
      value: { requestId: request.requestId, jobId: row.id },
    });
  }

  return toLeasedJob(leased);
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
 * is eligible or the node is at capacity or draining. Such a node still gets
 * a merge queue candidate that only it may sign
 */
export const lease = (deps, request) =>
  deps.tx.run(async () => {
    await parkBlocked(deps);
    await freeNodes(deps);
    const job = await leaseInTx(deps, request);
    return withPreviousReview(deps, job);
  });
