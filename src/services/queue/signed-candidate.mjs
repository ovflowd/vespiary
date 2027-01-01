import { randomToken } from '#core/ids.mjs';
import { KV_NAMESPACE } from '#updates/constants.mjs';

import {
  ACTIVE_STATES_SQL,
  LEASE_TOKEN_BYTES,
  NO_OPEN_WAIT,
} from '../constants.mjs';
import { getValue } from '../kv.mjs';
import { coresOf } from './claim-fitting.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { claim } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../types.d.ts' */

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
export const signsHere = row => {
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
 * projects whose writing jobs this node cannot run the Git hooks of
 * @returns {Promise<Row | undefined>} The claimed job
 */
export const claimSignedCandidate = async (deps, request, { now, hooked }) => {
  const { store } = deps;
  const { nodeId } = request;
  const queued = await store.all(
    `SELECT * FROM jobs
     WHERE state = 'queued' AND ${OWN} AND (available_at IS NULL OR available_at <= ?) AND ${NO_OPEN_WAIT}
     ORDER BY priority DESC, rank ASC, created_at ASC LIMIT 20`,
    [nodeId, now]
  );
  const row = queued.find(
    job => signsHere(job) && !hooked.includes(String(job.project_id))
  );
  if (!row || coresOf(row, request.cpu) > (request.cpu?.free ?? Infinity)) {
    return undefined;
  }

  const active = await store.all(
    `SELECT metadata FROM jobs WHERE lease_node = ? AND ${OWN} AND state IN ${ACTIVE_STATES_SQL}`,
    [nodeId, nodeId]
  );
  const updating = await updates(deps, nodeId);
  if (active.some(signsHere) || updating) {
    return undefined;
  }

  const token = randomToken(LEASE_TOKEN_BYTES);
  const claimed = await claim(deps, row, { nodeId, token, now });

  return claimed ? row : undefined;
};
