import { api } from './api.mjs';
import { PROVIDERS } from './constants.mjs';
import { useResource } from './hooks.mjs';

/** @import { ProviderInfo } from '../types.d.ts' */

/**
 * @typedef {{ name: string, platform?: string | null, capabilities?: string[] }} ClusterNode
 * A node as GET /nodes lists it
 */

/**
 * The platforms (`process.platform`) of local runtimes that run on some only:
 * MLX needs Apple silicon. Mirrors `LOCAL_RUNTIMES` in
 * src/providers/local/runtimes.mjs (a test checks). Nodes report no CPU
 * architecture, so an Intel Mac counts too; its executor leases no MLX jobs.
 */
export const PROVIDER_PLATFORMS = /** @type {Record<string, string[]>} */ ({
  mlx: ['darwin'],
});

/**
 * The nodes that can run a provider, by their platform, out of those that
 * run agent jobs. A node that reports no platform or no capabilities is not
 * held back, as on the server.
 *
 * @param {string} id - The provider id
 * @param {ClusterNode[] | null} nodes - The cluster's nodes, or null while
 * unknown
 * @returns {string[] | null} Names of the nodes that can, or null when every
 * node can or the nodes are unknown
 */
export const providerHosts = (id, nodes) => {
  const platforms = PROVIDER_PLATFORMS[id];
  if (!platforms || !nodes) {
    return null;
  }

  const runners = nodes.filter(
    node => !node.capabilities || node.capabilities.includes('agents')
  );
  const able = runners.filter(
    node => !node.platform || platforms.includes(node.platform)
  );

  return able.length === runners.length ? null : able.map(node => node.name);
};

/**
 * Whether to offer a provider: no node can run it hides it.
 *
 * @param {string} id - The provider id
 * @param {ClusterNode[] | null} nodes - The cluster's nodes, or null while
 * unknown
 * @returns {boolean} True to offer it
 */
export const providerShown = (id, nodes) =>
  providerHosts(id, nodes)?.length !== 0;

/**
 * Where a provider runs, when only some nodes can: ` on node-4`.
 *
 * @param {string} id - The provider id
 * @param {ClusterNode[] | null} nodes - The cluster's nodes, or null while
 * unknown
 * @returns {string} The suffix for its label, or nothing
 */
export const hostsSuffix = (id, nodes) => {
  const hosts = providerHosts(id, nodes);

  return hosts?.length ? ` on ${hosts.join(', ')}` : '';
};

/**
 * The providers to offer in a picker, each labelled with where it runs when
 * only some nodes can. The one already picked stays, so a form never drops
 * a stored value.
 *
 * @param {ClusterNode[] | null} nodes - The cluster's nodes, or null while
 * unknown
 * @param {string | null} [keep] - The provider already picked
 * @returns {ProviderInfo[]} The providers
 */
export const availableProviders = (nodes, keep = null) =>
  PROVIDERS.filter(
    provider => provider.id === keep || providerShown(provider.id, nodes)
  ).map(provider => ({
    ...provider,
    label: `${provider.label}${hostsSuffix(provider.id, nodes)}`,
  }));

/**
 * The cluster's nodes (GET /nodes), or null while loading, when they cannot
 * be read or when not wanted: then every provider is offered.
 *
 * @param {boolean} [wanted] - False skips the request
 * @returns {ClusterNode[] | null} The nodes
 */
export const useNodes = (wanted = true) => {
  const nodes = useResource(
    signal => (wanted ? api.get('/nodes', { signal }) : Promise.resolve(null)),
    [wanted]
  );

  return nodes.data?.nodes ?? null;
};

/**
 * `availableProviders` as the options of a select.
 *
 * @param {ClusterNode[] | null} nodes - The cluster's nodes, or null while
 * unknown
 * @param {string | null} [keep] - The provider already picked
 * @returns {{ value: string, label: string }[]} The options
 */
export const providerOptions = (nodes, keep = null) =>
  availableProviders(nodes, keep).map(provider => ({
    value: provider.id,
    label: provider.label,
  }));
