import { randomToken } from '#core/ids.mjs';
import { viewedJobCapacity } from '#executor/capacity.mjs';
import { KV_NAMESPACE } from '#updates/constants.mjs';

import { ACTIVE_STATES_SQL, LEASE_TOKEN_BYTES } from '../constants.mjs';
import { getValue } from '../kv.mjs';
import { slotsInUse } from '../runner-slots.mjs';
import { online, roomFor } from './lease/room.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { claim } from './rows.mjs';

/** @import { NodePolicy } from './node-holds.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, NodeInfo, QueueDeps } from '../types.d.ts' */

/** Candidate jobs of the merge queue that were queued for one node. */
const OWN = `created_by = 'merge-queue' AND mode = 'rw' AND node_affinity = ?`;

/**
 * Whether a job is a merge queue candidate that only its node may sign, and
 * that needs nothing but Git: the queue names the node for no other job of its
 * own. A job that regenerates files runs commands of the repository, so a node
 * that takes no jobs does not get it.
 *
 * @param {Row} row - A queued job
 * @returns {boolean} True for such a candidate
 */
const signsHere = row => {
  const { requireSignature, deterministic, generateFrom } =
    schedulingMetadata(row);

  return requireSignature === true && deterministic === true && !generateFrom;
};

/**
 * Whether an update of the node is under way. It waits until the node holds
 * no job and then restarts the daemon, so the node starts nothing new.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} nodeId - The node
 * @returns {Promise<boolean>} True while an update waits for or changes it
 */
const updates = async (deps, nodeId) => {
  const request = await getValue(deps, KV_NAMESPACE, `request:${nodeId}`);
  /** @type {{ nodes?: { id: string, state: string }[] } | undefined} */
  const rollout = await getValue(deps, KV_NAMESPACE, 'rollout');
  const step = rollout?.nodes?.find(row => row.id === nodeId);

  return (
    Boolean(request) ||
    ['draining', 'installing', 'checking'].includes(step?.state ?? '')
  );
};

/**
 * @param {QueueDeps} deps - Queue store
 * @param {string} nodeId - Signing node
 * @returns {Promise<boolean>} Whether this node can start a signing job.
 */
const signingRoom = async (deps, nodeId) => {
  const active = await deps.store.all(
    `SELECT metadata FROM jobs WHERE lease_node = ? AND ${OWN} AND state IN ${ACTIVE_STATES_SQL}`,
    [nodeId, nodeId]
  );
  const updating = await updates(deps, nodeId);
  return !active.some(signsHere) && !updating;
};

/**
 * @param {QueueDeps} deps - Queue store
 * @param {Row} row - Waiting job
 * @param {NodeInfo[]} nodes - Worker heartbeats
 * @param {Pick<NodePolicy,'now'|'offerOf'|'hookedOn'> & {maxConcurrentJobs:number}} policy - Signing node's offer
 * @returns {Promise<boolean>} Whether this job has the signing-only path.
 */
export const signingPath = async (deps, row, nodes, policy) => {
  if (
    row.created_by !== 'merge-queue' ||
    row.mode !== 'rw' ||
    !signsHere(row) ||
    Number(row.available_at) > policy.now
  ) {
    return false;
  }
  const node = nodes.find(item => item.id === row.node_affinity);
  if (!node || !online(node, policy.now)) {
    return false;
  }
  const runnerSlots = await slotsInUse(deps, node.id);
  const { limit: capacity } = viewedJobCapacity(node, {
    settings: node.role === 'satellite' ? null : policy.maxConcurrentJobs,
    runnerSlots,
  });
  const room = await roomFor(deps, { nodeId: node.id, capacity }, node);
  if (room) {
    return false;
  }
  const offer = await policy.offerOf(node.id);
  if (offer?.noGitHooks) {
    const hooked = await policy.hookedOn(node.role);
    if (hooked.includes(String(row.project_id))) {
      return false;
    }
  }
  return signingRoom(deps, node.id);
};

/**
 * Leases a merge queue candidate that only this node may sign and that needs
 * nothing but Git, for a node that takes no other job now: it drains or is at
 * its job limit.
 * The candidate cannot go elsewhere, and its queue would stand still until the
 * node takes jobs again. One runs at a time, and none starts while an update
 * of the node is under way.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The node
 * @param {{ now: number, hooked: string[] }} at - The current time, and the
 * projects whose candidates the node cannot run, since they have Git hooks
 * @returns {Promise<Row | undefined>} The claimed job
 */
export const claimSignedCandidate = async (deps, request, { now, hooked }) => {
  const { store } = deps;
  const { nodeId } = request;
  const queued = await store.all(
    `SELECT * FROM jobs
     WHERE state = 'queued' AND ${OWN} AND (available_at IS NULL OR available_at <= ?)
     ORDER BY priority DESC, rank ASC, created_at ASC LIMIT 20`,
    [nodeId, now]
  );
  const row = queued.find(
    job => signsHere(job) && !hooked.includes(String(job.project_id))
  );
  if (!row) {
    return undefined;
  }

  const available = await signingRoom(deps, nodeId);
  if (!available) {
    return undefined;
  }

  const token = randomToken(LEASE_TOKEN_BYTES);
  const claimed = await claim(deps, row, { nodeId, token, now });

  return claimed ? row : undefined;
};
