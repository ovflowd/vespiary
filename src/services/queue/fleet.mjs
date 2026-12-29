import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { jobTotal, viewedJobCapacity } from '#executor/capacity.mjs';
import { fromJson } from '#store/columns.mjs';

import { list, runsProviderJobs } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
import { hookReader, nodeHold, offerReader } from './node-holds.mjs';
import { targetReady } from './target-readiness.mjs';

/** @import { NodeInfo,QueueDeps } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/**
 * Only blame a node when every matching executor is blocked.
 * @param {NodeInfo[]} nodes - Live executors
 * @param {Row} row - Queued job
 * @param {boolean} [fallbacks] - Consider other providers on the same node
 * @returns {NodeInfo[]} The nodes able to run the job.
 */
export const matching = (nodes, row, fallbacks = false) => {
  const labels = /** @type {string[]} */ (fromJson(row.labels, []));
  return nodes.filter(
    node =>
      (!row.node_affinity || node.id === row.node_affinity) &&
      !(
        node.role === 'satellite' &&
        isFileProject({ sourceKind: row.source_kind })
      ) &&
      (fallbacks || runsProviderJobs(node.platform, row.provider)) &&
      labels.every(label => node.labels.includes(label))
  );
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

/** Check the exact target without letting a fallback stand in for it.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Proposed target and job constraints
 * @returns {Promise<boolean>} Whether a worker can take it, or the fleet is still unknown */
export async function canRun(deps, row) {
  const nodes = await list(deps);
  if (!nodes.length) {
    const accounts = await deps.accounts.list();
    if (
      row.kind === 'review' &&
      accounts.some(account => account.provider === row.provider) &&
      !row.account_id
    ) {
      const free = await deps.accounts.candidates(row.provider);
      return free.length > 0;
    }
    return true;
  }
  const now = deps.clock.now();
  const { maxConcurrentJobs } = await deps.settings.get('swarm');
  const live = liveNodes(nodes, now, maxConcurrentJobs);
  const project = await deps.projects.get(row.project_id);
  const ready = matching(live, {
    ...row,
    source_kind: project.sourceKind,
  }).filter(node => !node.draining);
  if (!ready.length) {
    return false;
  }
  const accounts = await deps.accounts.list();
  const policy = {
    offerOf: offerReader(deps),
    hookedOn: hookReader(deps),
    accounts,
    now,
    fallbacks: [],
  };
  const candidate = {
    ...row,
    metadata: { providerLocked: true, accountFailover: row.accountFailover },
  };
  for (const node of ready) {
    const hold = await nodeHold(deps, candidate, [node], policy);
    if (hold) {
      continue;
    }
    if (node.role === 'satellite') {
      return true;
    }
    const accepted = await targetReady(deps, {}, candidate);
    if (accepted) {
      return true;
    }
  }
  return false;
}
