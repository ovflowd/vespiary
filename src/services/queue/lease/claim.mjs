import { randomToken } from '#core/ids.mjs';

import { LEASE_CANDIDATES, LEASE_TOKEN_BYTES } from '../../constants.mjs';
import { list as listNodes } from '../../nodes.mjs';
import { fallbackPolicy } from '../availability.mjs';
import { parkTarget } from '../failure.mjs';
import { routeJob, recordFallback } from '../fallbacks.mjs';
import { avoidsNode, jobHold, reviewHold } from '../holds.mjs';
import { hasSource } from '../job-node.mjs';
import { estimateMemory } from '../memory.mjs';
import { noRefusalTarget } from '../refusal-targets.mjs';
import { reviewStopped } from '../review-stop.mjs';
import { claim } from '../rows.mjs';
import { targetHold, targetReady } from '../target-readiness.mjs';
import { findCandidates } from './candidates.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../../types.d.ts' */

/** @import { leaseTurns } from '../lease-turns.mjs' */

/** @typedef {Awaited<ReturnType<typeof leaseTurns>>} Turns */

/**
 * Lock a review before checking the series decision that governs its claim.
 * @param {QueueDeps} deps - Transaction and settings
 * @param {Row} candidate - Eligible job
 * @param {{nodeId:string,paused:boolean}} scheduling - Node that asks for work, and whether the review scheduler is paused
 * @returns {Promise<boolean>} Whether the job may be claimed now.
 */
const canClaim = async (deps, candidate, { nodeId, paused }) => {
  const avoids = await avoidsNode(deps, candidate, nodeId);
  if (avoids) {
    return false;
  }
  const local = await hasSource(deps, candidate, nodeId);
  if (!local) {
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
 * @returns {Promise<number> | undefined} The expected memory use, or nothing
 * without an offer.
 */
const candidateEstimate = (deps, row, offer, learned) =>
  offer ? estimateMemory(deps, row, offer, learned) : undefined;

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

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Candidate job
 * @param {string} reason - Routing failure on this node
 * @returns {Promise<number>} Number of parked jobs
 */
async function parkUnrunnable(deps, row, reason) {
  const park = await canParkRoute(deps, row, reason);
  return park ? parkTarget(deps, row, reason) : 0;
}

/**
 * @param {QueueDeps} deps - Queue services
 * @param {LeaseRequest} request - Worker offer
 * @param {Row} candidate - Queued job
 * @param {Parameters<typeof routeJob>[3]} policy - Routing restrictions
 * @returns {ReturnType<typeof routeJob>} Lease target or wait
 */
const routeCandidate = async (deps, request, candidate, policy) => {
  /** @type {Row|undefined} */
  let held;
  const routing = policy && {
    ...policy,
    /** @param {Row} target - Candidate target
     * @returns {Promise<string|null>} Why this account must wait */
    hold: async target => {
      const reason = await targetHold(deps, request, target);
      if (reason) {
        held ??= target;
      }
      return reason;
    },
  };
  const decision = await routeJob(deps, candidate, request.nodeId, routing);
  if (decision === null && held) {
    await targetReady(deps, request, held, true);
  }
  return decision;
};

/**
 * Claim in queue order, paging past unavailable targets without starving later jobs.
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{now:number,skip:string[],unsupported:string[],gpuWaits:boolean,hooked:string[],turns:Turns}} filter - Capacity, time and whose turn it is
 * @returns {Promise<Row|undefined>} Claimed job
 */
export const claimFirst = async (deps, request, filter) => {
  const { now, skip } = filter;
  const policy = await fallbackPolicy(deps, request);
  for (const provider of filter.unsupported) {
    policy?.reasons.set(provider, 'is unavailable');
  }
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
      const decision = await routeCandidate(deps, request, candidate, routing);
      if (decision === null) {
        continue;
      }
      if (decision && 'park' in decision) {
        const removed = await parkUnrunnable(deps, candidate, decision.park);
        offset -= removed;
        continue;
      }
      const target = decision
        ? { ...candidate, provider: decision.provider }
        : candidate;
      const ready = await targetReady(deps, request, target, true);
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
