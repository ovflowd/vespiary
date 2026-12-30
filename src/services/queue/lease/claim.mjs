import { isProofRun } from '#executor/integration-job.mjs';

import { ACTIVE_STATES_SQL, LEASE_CANDIDATES } from '../../constants.mjs';
import { toJob } from '../../job-model.mjs';
import { list as listNodes } from '../../nodes.mjs';
import { fallbackPolicy } from '../availability.mjs';
import { claimFitting } from '../claim-fitting.mjs';
import { parkTarget } from '../failure.mjs';
import { routeJob } from '../fallbacks.mjs';
import { avoidsNode, jobHold, reviewHold } from '../holds.mjs';
import { hasSource } from '../job-node.mjs';
import { schedulingMetadata } from '../metadata.mjs';
import { fleetReader, leftToOthers } from '../own-review.mjs';
import { noRefusalTarget } from '../refusal-targets.mjs';
import { reviewStopped } from '../review-stop.mjs';
import { findCandidates } from './candidates.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../../types.d.ts' */
/** @import { leaseTurns } from '../lease-turns.mjs' */

/** @typedef {Awaited<ReturnType<typeof leaseTurns>>} Turns */

/** The proof of a check rule can run for hours. So a node runs one at a time,
 * and with more than one slot it keeps one free for other work.
 * @param {QueueDeps} deps - Store
 * @param {Pick<LeaseRequest,'nodeId'|'capacity'|'ruleProof'>} request - Node
 * @returns {Promise<boolean>} Whether it may take one now */
const mayProve = async ({ store }, { nodeId, capacity, ruleProof }) => {
  if (!ruleProof) {
    return false;
  }
  const active = await store.all(
    `SELECT * FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}`,
    [nodeId]
  );
  const slots = capacity ?? 1;
  return (
    !active.some(row => isProofRun(toJob(row))) &&
    (slots <= 1 || active.length + 1 < slots)
  );
};

/**
 * Lock a review before checking the series decision that governs its claim.
 * @param {QueueDeps} deps - Transaction and settings
 * @param {Row} candidate - Eligible job
 * @param {{request:LeaseRequest,paused:boolean,fleet:ReturnType<typeof fleetReader>}} scheduling
 * Node that asks for work, whether the review scheduler is paused, and the nodes
 * @returns {Promise<boolean>} Whether the job may be claimed now.
 */
const canClaim = async (deps, candidate, scheduling) => {
  const { request, paused } = scheduling;
  const { nodeId } = request;
  if (isProofRun(toJob(candidate))) {
    const free = await mayProve(deps, request);
    if (!free) {
      return false;
    }
  }
  const avoids = await avoidsNode(deps, candidate, nodeId);
  if (avoids) {
    return false;
  }
  const local = await hasSource(deps, candidate, nodeId);
  if (!local) {
    return false;
  }
  const left = await leftToOthers(deps, candidate, scheduling);
  if (left) {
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

/** @param {QueueDeps} deps - Local accounts
 * @param {LeaseRequest} request - Executing node's offer
 * @param {Row} row - Routed job
 * @returns {Promise<boolean>} Whether the node may use the account under its
 * terms.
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

/** Wait for other nodes that could still run an independent review.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Candidate job
 * @param {string} reason - Routing failure on this node
 * @returns {Promise<boolean>} Whether the failure applies across the queue
 */
async function canParkRoute(deps, row, reason) {
  if (reason !== noRefusalTarget || row.node_affinity) {
    return true;
  }
  const nodes = await listNodes(deps);
  const hold = await jobHold(deps, row.id, nodes);
  return !nodes.length || hold === noRefusalTarget;
}

/**
 * Claim in queue order, paging past unavailable targets without starving later jobs.
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{now:number,skip:string[],never:string[],gpuWaits:boolean,hooked:string[],turns:Turns}} filter - Capacity, providers skipped whatever the node says, time and whose turn it is
 * @returns {Promise<Row|undefined>} Claimed job
 */
export const claimFirst = async (deps, request, filter) => {
  const { now, skip, never } = filter;
  const policy = await fallbackPolicy(deps, request);
  const { review } = await deps.settings.get('swarm');
  const routing = policy && { ...policy, skip, now };
  const fleet = fleetReader(deps);
  const scheduling = { request, paused: review.paused, fleet };

  for (let offset = 0; ; offset += LEASE_CANDIDATES) {
    const candidates = await findCandidates(deps, request, {
      ...filter,
      skip: skip.filter(id => never.includes(id) || !policy?.reasons.has(id)),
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
        const park = await canParkRoute(deps, candidate, decision.park);
        if (park) {
          const removed = await parkTarget(deps, candidate, decision.park);
          offset -= removed;
        }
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
