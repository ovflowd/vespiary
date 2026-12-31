import { api } from './api.mjs';
import { PROVIDERS } from './constants.mjs';
import { providerLabel } from './format.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Resource } from '../types.d.ts' */
/** @import { ProviderInfo } from '../types.d.ts' */

/**
 * @typedef {{ id?: string, name: string, labels?: string[], platform?: string | null, capabilities?: string[] }} ClusterNode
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
 * Older nodes ran agents before they reported capabilities.
 * @param {ClusterNode} node - Possible executor
 * @returns {boolean} Whether the node accepts agent jobs
 */
export const runsAgents = node =>
  !node.capabilities || node.capabilities.includes('agents');

/**
 * Older responses may omit labels. Only rule out known mismatches.
 * @param {ClusterNode} node - Possible executor
 * @param {string[]} [labels] - Required labels
 * @returns {boolean} Whether the node matches the requirements
 */
export const matchesLabels = (node, labels = []) =>
  labels.every(label => node.labels?.includes(label) ?? true);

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

  const runners = nodes.filter(runsAgents);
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

/** @typedef {'swarm'|'review'|'research'|'orchestrator'} ProviderRole */
/** @typedef {{provider:string,project?:string,node?:string,labels?:string[],role?:ProviderRole,lenient?:boolean}} ProviderTarget */
/** @typedef {Partial<Record<ProviderRole,string|null>>} RoleProblems */
/** @typedef {{providers:ProviderStatus[],node?:{id:string},defaultMode?:string}} ProviderList */
/** @typedef {{id:string,enabled?:boolean,roles?:RoleProblems,pickerRoles?:RoleProblems,remoteRoles?:RoleProblems,remotePickerRoles?:RoleProblems,detected?:{installed:boolean,detail?:string}}} ProviderStatus */

/**
 * @param {string} [project] - Project name or ID for inherited job models
 * @param {string} [node] - Pinned executor
 * @returns {string} The display name of the executor selected for the job.
 */
export const providerQuery = (project, node) => {
  if (!project) {
    return '';
  }
  const params = new URLSearchParams({ project });
  if (node) {
    params.set('nodeAffinity', node);
  }
  return params.toString();
};

/**
 * @param {string|null} query - Skip the request when the form supplies status
 * @returns {Resource<ProviderList | undefined> & { replace: (value: ProviderList | undefined) => void }} The provider-status resource for the requested roles.
 */
export const useProviderStatus = query =>
  useResource(
    /** @param {AbortSignal} signal - Request cancellation
     * @returns {Promise<ProviderList|undefined>} Provider role checks */
    signal => {
      if (query === null) {
        return Promise.resolve(undefined);
      }
      return query
        ? api.get(`/providers?${query}`, { signal })
        : api.get('/providers', { signal });
    },
    [query]
  );

/**
 * Match the executor's job platforms as well as local runtime requirements.
 * @param {ClusterNode} node - Possible executor
 * @param {string} id - Provider
 * @returns {boolean} Whether this host can run the provider
 */
export const canRun = (node, id) => {
  if (!runsAgents(node)) {
    return false;
  }
  if (!node.platform) {
    return true;
  }
  if (node.platform === 'darwin') {
    return ['mlx', 'ollama'].includes(id);
  }
  return node.platform === 'linux' && providerShown(id, [node]);
};

/**
 * @param {{kind?:string,mode?:string}} job - Job being edited
 * @returns {ProviderRole} Role checked by the executor
 */
export const jobRole = job => {
  if (job.kind === 'review') {
    return 'review';
  }
  return job.mode === 'ro' ? 'research' : 'swarm';
};

/**
 * @param {ProviderStatus} item - Provider status
 * @param {ProviderRole} role - Requested role
 * @param {boolean} here - Only the responding daemon can run this target
 * @param {boolean} [lenient] - The caller asks for a model when needsModel
 * @returns {{ problem: string | null | undefined; needsModel: boolean }} The provider error and whether the role requires an explicit model.
 */
const roleChoices = (item, role, here, lenient) => {
  const defaults = here ? item.roles : (item.remoteRoles ?? item.roles);
  const picker = here ? item.pickerRoles : item.remotePickerRoles;
  return {
    problem: ((lenient && picker) || defaults)?.[role],
    needsModel: Boolean(defaults?.[role]),
  };
};

/**
 * Detection describes the responding node only. Never rule out another
 * executor based on a missing local installation.
 * @param {ProviderList|undefined} status - GET /providers
 * @param {ClusterNode[]|null} nodes - Cluster hosts
 * @param {ProviderTarget} target - Picker scope
 * @returns {{id:string,label:string,reason?:string|null,needsModel?:boolean}[]} Enabled providers and any saved selection
 */
export const providerChips = (status, nodes, target) => {
  const role = target.role ?? 'swarm';
  const hosts = (nodes ?? []).filter(
    host =>
      (!target.node || host.id === target.node) &&
      matchesLabels(host, target.labels)
  );
  const checkHosts = role !== 'orchestrator' && nodes?.length;
  const hostReason =
    target.node && hosts.length
      ? 'This node cannot run this provider'
      : 'No eligible node can run this provider';
  /** @type {ProviderStatus[]} */
  const items = status?.providers ?? PROVIDERS;
  return items
    .filter(item => item.enabled !== false || item.id === target.provider)
    .map(item => {
      const { id } = item;
      const eligible = hosts.filter(host => canRun(host, id));
      const here =
        role === 'orchestrator' ||
        (eligible.length === 1 &&
          eligible[0].id &&
          eligible[0].id === status?.node?.id);
      const { problem, needsModel } = roleChoices(
        item,
        role,
        Boolean(here),
        target.lenient
      );
      let reason = problem;
      if (item.enabled === false) {
        reason = 'Disabled in provider settings';
      } else if (checkHosts && !eligible.length) {
        reason = hostReason;
      } else if (!reason && here && item.detected?.installed === false) {
        reason = item.detected.detail || 'Not installed on this node';
      }
      return {
        id,
        label: providerLabel(id),
        reason,
        needsModel: !reason && needsModel,
      };
    });
};
