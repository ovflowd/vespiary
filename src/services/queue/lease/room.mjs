import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { jobTotal, viewedJobCapacity } from '#executor/capacity.mjs';
import { sqlList } from '#store/sql.mjs';

import { ACTIVE_STATES_SQL } from '../../constants.mjs';
import { runsAgents } from '../../nodes.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LeaseRequest, NodeInfo, QueueDeps } from '../../types.d.ts' */

/**
 * Whether a node may take another job: it runs agents, is not draining and is
 * below its capacity. A node without the `agents` capability never takes one,
 * whatever capacity it reports.
 *
 * @param {QueueDeps} deps - The store
 * @param {Pick<LeaseRequest,'nodeId'|'capacity'|'signedOnly'>} request - The lease request
 * @param {Row | undefined} node - The node's row
 * @returns {Promise<boolean>} True when it may
 */
export const roomFor = async (
  { store },
  { nodeId, capacity, signedOnly },
  node
) => {
  if (signedOnly || (node && Number(node.draining) === 1)) {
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
 * @param {NodeInfo} node - Worker
 * @param {number} now - Snapshot time
 * @returns {boolean} Whether the worker's heartbeat is recent.
 */
export const online = (node, now) => now - node.lastSeenAt <= STALE_AFTER_MS;

/**
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {number} now - Snapshot time
 * @param {number} settings - Shared job limit
 * @returns {NodeInfo[]} Executors with a recent heartbeat.
 */
export const liveNodes = (nodes, now, settings) =>
  nodes.filter(
    node =>
      online(node, now) &&
      jobTotal(
        viewedJobCapacity(node, {
          settings: node.role === 'satellite' ? null : settings,
          runnerSlots: 0,
        })
      ) !== 0
  );

/**
 * The providers this node already runs as many jobs of as its limit allows.
 *
 * @param {QueueDeps} deps - The store
 * @param {LeaseRequest} request - The lease request
 * @returns {Promise<string[]>} The providers to skip
 */
export const fullProviders = async ({ store }, { nodeId, providerLimits }) => {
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
