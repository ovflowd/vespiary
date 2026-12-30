import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { fromJson } from '#store/columns.mjs';

import { list, runsProviderJobs } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
import { liveNodes } from './lease/room.mjs';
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

/** Check the exact target without letting a fallback stand in for it.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Proposed target and job constraints
 * @param {{remoteOnly?:boolean,allowBusy?:boolean}} [options] - Require an explicit satellite offer or allow waiting for a slot
 * @returns {Promise<boolean>} Whether a worker can take it, or the fleet is still unknown */
export async function canRun(deps, row, { remoteOnly, allowBusy } = {}) {
  const nodes = await list(deps);
  if (!nodes.length) {
    return remoteOnly ? false : readyWithoutWorkers(deps, row);
  }
  const now = deps.clock.now();
  const { maxConcurrentJobs } = await deps.settings.get('swarm');
  const live = liveNodes(nodes, now, maxConcurrentJobs);
  const project = await deps.projects.get(row.project_id);
  const ready = matching(live, {
    ...row,
    source_kind: project.sourceKind,
  }).filter(node => !node.draining && supportsRuntime(node, row));
  if (!ready.length) {
    return false;
  }
  const accounts = await deps.accounts.list();
  const policy = {
    offerOf: offerReader(deps, allowBusy),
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
    if (remoteOnly) {
      const offered = await offersProvider(policy.offerOf, node, row.provider);
      if (!offered) {
        continue;
      }
    }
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

/** @param {NodeInfo} node - Worker platform and architecture
 * @param {Row} row - Candidate provider and any node affinity
 * @returns {boolean} Whether the worker supports the local runtime
 */
function supportsRuntime(node, { provider: candidate, node_affinity }) {
  if (node_affinity && !node.platform) {
    return true;
  }
  const provider = String(candidate);
  return (
    (provider !== 'ollama' && provider !== 'mlx') ||
    runtimeSupported(LOCAL_RUNTIMES[provider], {
      platform: node.platform ?? '',
      arch: String(node.stats.arch ?? ''),
    })
  );
}

/** @param {ReturnType<typeof offerReader>} offerOf - Read a live worker’s offer
 * @param {NodeInfo} node - Eligible worker
 * @param {string} provider - Provider enabled on the worker
 * @returns {Promise<boolean>} Whether a satellite explicitly offers this provider
 */
async function offersProvider(offerOf, node, provider) {
  if (node.role !== 'satellite') {
    return false;
  }
  const offer = await offerOf(node.id);
  return Boolean(
    offer?.remote && offer.reportsAvailability && !offer.unavailable[provider]
  );
}

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Proposed target
 * @returns {Promise<boolean>} Whether local account state permits a review before workers register
 */
async function readyWithoutWorkers(deps, row) {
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
