import { invalid } from '#core/errors.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { fromJson } from '#store/columns.mjs';

import { runsAgents, runsProviderJobs } from '../nodes.mjs';

/** @import { QueueDeps } from '../types.d.ts' */

/** Check known runtime constraints even when an older node omits its architecture.
 * @param {string} platform - Reported platform
 * @param {unknown} arch - Architecture from the heartbeat
 * @param {string} provider - Candidate provider
 * @returns {boolean} Whether the platform supports this provider */
export function supportsPinnedProvider(platform, arch, provider) {
  if (!platform) {
    return true;
  }
  if (!runsProviderJobs(platform, provider)) {
    return false;
  }
  if (provider === 'ollama' || provider === 'mlx') {
    const runtime = LOCAL_RUNTIMES[provider];
    return typeof arch === 'string' && arch
      ? runtimeSupported(runtime, { platform, arch })
      : !runtime.platforms ||
          runtime.platforms.some(host => host.startsWith(`${platform}-`));
  }
  return true;
}

/**
 * A pinned job must be leaseable on its node even after a provider change.
 * @param {Pick<QueueDeps,'store'>} deps - Queue store
 * @param {string} nodeId - Pinned node
 * @param {string} provider - Requested provider
 * @param {string[]} labels - Required job labels
 * @returns {Promise<string|undefined>} Why the target cannot run on the node
 */
export const pinProblem = async ({ store }, nodeId, provider, labels) => {
  const node = await store.get(
    'SELECT platform, capabilities, labels, stats FROM nodes WHERE id = ?',
    [nodeId]
  );
  if (!node) {
    return;
  }
  if (!runsAgents(node)) {
    return `Node ${nodeId} cannot run agent jobs`;
  }
  const available = fromJson(node.labels, []);
  const missing = labels.filter(label => !available.includes(label));
  if (missing.length) {
    return `Node ${nodeId} lacks required labels: ${missing.join(', ')}`;
  }
  const { platform } = node;
  const { arch } = fromJson(node.stats, {});
  if (!supportsPinnedProvider(platform, arch, provider)) {
    return `Node ${nodeId} (${platform}) cannot run ${provider} jobs`;
  }
};

/** Enforce the node restrictions when saving a job.
 * @param {Parameters<typeof pinProblem>} args - Store, node and target
 */
export const validatePin = async (...args) => {
  const problem = await pinProblem(...args);
  if (problem) {
    throw invalid(problem);
  }
};
