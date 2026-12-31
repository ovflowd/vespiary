import { requestedCores } from '#config/sections/capacity.mjs';
import { randomToken } from '#core/ids.mjs';

import { LEASE_TOKEN_BYTES } from '../constants.mjs';
import { recordFallback } from './fallbacks.mjs';
import { estimateMemory } from './memory.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { claim } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, QueueDeps } from '../types.d.ts' */
/** @import { leaseTurns } from './lease-turns.mjs' */

/** @typedef {Awaited<ReturnType<typeof leaseTurns>>} Turns */

/**
 * Estimate only when the node sent a memory offer.
 * @param {QueueDeps} deps - Queue storage
 * @param {Row} row - Routed job
 * @param {LeaseRequest['memory']} offer - Node headroom
 * @param {Map<string, number>} learned - What this lease has read already
 * @returns {Promise<number> | undefined} The expected memory use, or nothing without an offer.
 */
const candidateEstimate = (deps, row, offer, learned) =>
  offer ? estimateMemory(deps, row, offer, learned) : undefined;

/**
 * Claim a job if its memory and CPU cores fit. If not, the turns say what comes next.
 * @param {QueueDeps} deps - Services
 * @param {LeaseRequest} request - Node
 * @param {{candidate:Row,target:Row,decision:Parameters<typeof recordFallback>[2]|false}} routed - Job and where it runs
 * @param {Turns} turns - What the node remembers
 * @returns {Promise<'claimed'|'next'|'hold'>} Whether to go on to the next job
 */
export const claimFitting = async (deps, request, routed, turns) => {
  const { candidate, target, decision } = routed;
  const { nodeId, memory } = request;
  const cores = coresOf(candidate, request.cpu);
  if (cores > (request.cpu?.free ?? Infinity)) {
    return turns.pass(candidate, { cores }) ? 'next' : 'hold';
  }
  const estimate = await candidateEstimate(deps, target, memory, turns.learned);
  if (estimate !== undefined && estimate > (memory?.free ?? Infinity)) {
    return turns.pass(candidate, { memory: estimate }) ? 'next' : 'hold';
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

/** @param {Row} row - Candidate
 * @param {LeaseRequest['cpu']} offer - Absent for earlier nodes
 * @returns {number} The cores it reserves, none without a limit
 */
export function coresOf(row, offer) {
  return offer ? (requestedCores(schedulingMetadata(row).cpu, offer) ?? 0) : 0;
}
