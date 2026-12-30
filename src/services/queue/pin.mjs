import { invalid } from '#core/errors.mjs';
import { MLX_PLATFORMS } from '#providers/local/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { runsAgents, runsProviderJobs } from '../nodes.mjs';

/** @import { QueueDeps } from '../types.d.ts' */

/** Use the same platform check for a pin and for alternatives to its target.
 * @param {string|null|undefined} platform - Platform reported by the node
 * @param {string} provider - Candidate provider
 * @returns {boolean} Whether the platform supports this provider */
export const supportsPinnedProvider = (platform, provider) =>
  !platform ||
  (runsProviderJobs(platform, provider) &&
    (provider !== 'mlx' ||
      MLX_PLATFORMS.some(host => host.startsWith(`${platform}-`))));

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
    'SELECT platform, capabilities, labels FROM nodes WHERE id = ?',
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
  if (!supportsPinnedProvider(platform, provider)) {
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
