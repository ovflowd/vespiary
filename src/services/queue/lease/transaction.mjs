import { PROVIDER_IDS } from '#config/constants.mjs';
import { notFound } from '#core/errors.mjs';
import { toJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { ACTIVE_STATES_SQL, LEASE_REQUESTS } from '../../constants.mjs';
import { toLeasedJob } from '../../job-model.mjs';
import { getValue, setValue } from '../../kv.mjs';
import { lockNodeLeases, runsAgents, runsProviderJobs } from '../../nodes.mjs';
import { withPreviousReview } from '../../review/context.mjs';
import { heartbeat } from '../active.mjs';
import { noteFinalCommits } from '../final-commits-note.mjs';
import { resolveFollowupDependencies } from '../followup-dependency.mjs';
import { hookProjects } from '../git-hooks.mjs';
import { freeNodes } from '../job-node.mjs';
import { leaseTurns } from '../lease-turns.mjs';
import { schedulingMetadata } from '../metadata.mjs';
import { agentProjects, recordOffer } from '../node-holds.mjs';
import { noteRun } from '../own-review.mjs';
import { parkBlocked } from '../relations.mjs';
import { reviewStopped } from '../review-stop.mjs';
import { jobSubject } from '../rows.mjs';
import { claimSignedCandidate } from '../signed-candidate.mjs';
import { gpuFull } from './candidates.mjs';
import { claimFirst } from './claim.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeasedJob, LeaseRequest, QueueDeps } from '../../types.d.ts' */

/**
 * The job an earlier request with the same id leased, when the node still
 * holds it: a request repeated because its response was lost gets that job.
 *
 * @param {QueueDeps} deps - The store and master key
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<{ row: Row, replayUntil: number } | undefined>} The held job and original expiry
 */
const replayedLease = async (deps, { nodeId, requestId }) => {
  if (!requestId) {
    return undefined;
  }

  const last = await getValue(deps, LEASE_REQUESTS, nodeId);

  if (last?.requestId !== requestId) {
    return undefined;
  }

  const row = await deps.store.get(
    `SELECT * FROM jobs WHERE id = ? AND lease_node = ? AND state = 'leased'${forUpdate(deps.store)}`,
    [last.jobId, nodeId]
  );
  // Requests stored before the upgrade have no deadline. Let them expire.
  return row ? { row, replayUntil: last.replayUntil ?? 0 } : undefined;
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
 * Whether a node has room for one more job.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @param {Row | undefined} node - The node's row
 * @returns {Promise<boolean>} Whether the node may take any job
 */
const roomFor = async (deps, request, node) => {
  if (request.signedOnly) {
    return false;
  }
  const room = await hasRoom(deps, request, node);

  return room;
};

/**
 * Claims the first job a node with room can take.
 *
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{ node: Row | undefined, now: number, barred: string[] }} at - The
 * node's row, the current time and the projects whose writing jobs it cannot
 * run
 * @returns {Promise<Row | undefined>} Claimed job
 */
const claimWithRoom = async (deps, request, { node, now, barred }) => {
  const full = await fullProviders(deps, request);
  const platform = platformSkips(node);
  const skip = [...new Set([...platform, ...full])];
  // What a satellite says about its accounts opens no provider to it.
  const never = request.noFileProjects ? platform : [];
  const gpuWaits = await gpuFull(deps, request);
  const turns = await leaseTurns(deps, request.nodeId);
  const row = await claimFirst(deps, request, {
    now,
    skip,
    never,
    gpuWaits,
    barred,
    turns,
  });
  await turns.save(row);
  const blocked = turns.blocked();
  if (!row && blocked) {
    if ('memory' in blocked) {
      request.memoryBlocked?.(blocked.memory);
    } else {
      request.cpuBlocked?.();
    }
  }

  return row;
};

/** Retries that spend no attempt, and a person's Retry, leave no other trace.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Claimed job */
const countFixRun = async ({ store }, row) => {
  const metadata = schedulingMetadata(row);
  if (metadata.mergeFix) {
    metadata.mergeRuns = (Number(metadata.mergeRuns) || 0) + 1;
    await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      toJson(metadata),
      row.id,
    ]);
  }
};

/**
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {Row | undefined} node - The node's row
 * @returns {Promise<string[]>} The projects whose writing jobs the node cannot
 * run: it lacks the agent user their Git hooks need, or a release that fills in
 * their trailers
 */
const barredProjects = async (deps, { noGitHooks, noAgentTrailer }, node) => {
  /** @type {string[]} */
  const barred = [];
  if (noGitHooks) {
    const hooked = await hookProjects(deps, node?.role);
    barred.push(...hooked);
  }
  if (noAgentTrailer) {
    const outdated = await agentProjects(deps);
    barred.push(...outdated);
  }

  return barred;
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
  // capacity count, and a retry miss the first request's record.
  await lockNodeLeases(store, request.nodeId);

  const replayed = await replayedLease(deps, request);

  if (replayed) {
    const { row, replayUntil } = replayed;
    const stopped = await reviewStopped(deps, row.kind, row.id, true);
    // Only the original lease period admits retries. Each accepted reply
    // needs a full period for fencing, even when it arrives near expiry.
    if (stopped || clock.now() >= replayUntil) {
      return null;
    }
    const job = toLeasedJob(row);
    const renewal = await heartbeat(deps, job.id, job.leaseToken);
    return { ...job, ...renewal };
  }

  await recordOffer(deps, request);
  const node = await nodeRow(deps, request.nodeId);

  // A satellite joins before it asks, so one without a row was removed after
  // its request was let in, and could neither renew nor settle a job.
  if (!node && request.noFileProjects) {
    throw notFound(`node ${request.nodeId} not found`);
  }

  const room = await roomFor(deps, request, node);
  const now = clock.now();
  const barred = await barredProjects(deps, request, node);
  const claiming = room
    ? claimWithRoom(deps, request, { node, now, barred })
    : claimSignedCandidate(deps, request, { now, barred });
  const row = await claiming;

  if (!row) {
    return null;
  }

  await countFixRun(deps, row);
  await noteRun(deps, request, row.id);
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
      value: {
        requestId: request.requestId,
        jobId: row.id,
        replayUntil: Number(leased.lease_expires_at),
      },
    });
  }

  return { ...toLeasedJob(leased), leaseTtlMs: deps.leaseTtlMs };
};

/**
 * Atomically leases the first eligible queued job for a node. With a
 * `requestId`, a request repeated because its response was lost gets the
 * job the first one leased, while the node holds it within the original period.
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
    await resolveFollowupDependencies(deps);
    const job = await leaseInTx(deps, request);
    return withPreviousReview(deps, job);
  });
