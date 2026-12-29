import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { getProvider } from '#providers/registry.mjs';

import { LEASE_OFFERS } from '../constants.mjs';
import { getValue, setValue } from '../kv.mjs';
import { lacksModel, routeJob } from './fallbacks.mjs';
import { hookProjects } from './git-hooks.mjs';
import { schedulingMetadata } from './metadata.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Account, LeaseRequest, NodeInfo, QueueDeps } from '../types.d.ts' */

/**
 * @typedef {object} LeaseOffer
 * @property {Record<string,string>} unavailable - Providers the node cannot run
 * @property {boolean} remote - A satellite, which picks from its own accounts
 * @property {string[]} [pendingTerms] - Its account targets, if it sends them
 * @property {boolean} [noGitHooks] - It has no agent user to run Git hooks
 */

/** @param {Row} row - Waiting job
 * @returns {string} Action for a provider with no worker */
export const noWorker = row =>
  `No matching node taking jobs can run ${getProvider(row.provider).label}. Enable it and sign in on a matching worker or change the job provider.`;

const NO_PIN = 'no node has a usable account for this pin';
export const NO_HOOKS =
  'no matching node has the agent user that Git hooks need';

/**
 * @param {string} provider - Provider that needs a model
 * @returns {string} The hold text shown for the job.
 */
const noModel = provider =>
  `no online node has a model for ${getProvider(provider).label}`;

/**
 * @param {string} provider - Provider that needs a model
 * @returns {string} The hold text when some nodes lack the model and the rest
 * the agent user.
 */
const noModelWithHooks = provider =>
  `no matching node has both a model for ${getProvider(provider).label} and the agent user that Git hooks need`;

/**
 * Keep what a node last offered, so a job it refuses can say why. Written
 * only on change: nodes poll every few seconds.
 * @param {QueueDeps} deps - Queue store
 * @param {LeaseRequest} request - Lease poll
 */
export const recordOffer = async (deps, request) => {
  const { nodeId, signedOut, pendingTerms, noFileProjects, noGitHooks } =
    request;
  if (!request.unavailable && !signedOut && !noFileProjects) {
    return;
  }
  /** @type {LeaseOffer} */
  const offer = {
    unavailable:
      request.unavailable ??
      Object.fromEntries((signedOut ?? []).map(id => [id, 'is signed out'])),
    remote: Boolean(noFileProjects),
    pendingTerms,
    noGitHooks,
  };
  for (const [provider, limit] of Object.entries(
    request.providerLimits ?? {}
  )) {
    if (limit === 0 && !offer.unavailable[provider]) {
      offer.unavailable = {
        ...offer.unavailable,
        [provider]: 'is unavailable',
      };
    }
  }
  const previous = await getValue(deps, LEASE_OFFERS, nodeId);
  if (JSON.stringify(previous) !== JSON.stringify(offer)) {
    await setValue(deps, {
      namespace: LEASE_OFFERS,
      key: nodeId,
      value: offer,
    });
  }
};

/**
 * Share node offers across all jobs in a queue snapshot.
 * @param {QueueDeps} deps - Queue store
 * @returns {(nodeId: string) => Promise<LeaseOffer | undefined>} A cached
 * reader of node offers.
 */
export const offerReader = deps => {
  /** @type {Map<string, LeaseOffer | undefined>} */
  const cache = new Map();
  /**
   * @param {string} nodeId - Node
   * @returns {Promise<LeaseOffer | undefined>} The node's last offer, if it
   * sent one.
   */
  return async nodeId => {
    if (!cache.has(nodeId)) {
      const offer = await getValue(deps, LEASE_OFFERS, nodeId);
      cache.set(nodeId, offer);
    }
    return cache.get(nodeId);
  };
};

/**
 * Share the projects with Git hooks across all jobs in a queue snapshot.
 * @param {QueueDeps} deps - Queue services
 * @returns {(role: NodeInfo['role']) => Promise<string[]>} A reader of the projects with hooks for a node role.
 */
export const hookReader = deps => {
  /** @type {Map<string, string[]>} */
  const cache = new Map();
  /**
   * @param {NodeInfo['role']} role - How the node takes part in the cluster
   * @returns {Promise<string[]>} The projects with hooks on such a node.
   */
  return async role => {
    let hooked = cache.get(role);
    if (!hooked) {
      hooked = await hookProjects(deps, role);
      cache.set(role, hooked);
    }
    return hooked;
  };
};

/**
 * @param {Row} row - Queued job
 * @param {LeaseOffer} offer - What the node cannot run
 * @param {NodePolicy} policy - This installation's accounts, and the only node
 * @returns {string | null} Why the node cannot run the job, or null.
 */
const unavailableReason = (
  row,
  { unavailable, remote },
  { accounts, only }
) => {
  const reason = unavailable[row.provider];
  if (!reason) {
    return null;
  }
  if (row.account_id && !/^is (?:disabled|unavailable)$/.test(reason)) {
    return NO_PIN;
  }
  const { label } = getProvider(row.provider);
  const where = only ? ` on ${only}` : '';
  const own = accounts.filter(account => account.provider === row.provider);
  if (
    !remote &&
    reason === 'is signed out' &&
    own.length &&
    own.every(account => !account.enabled)
  ) {
    return `every managed ${label} account is disabled and its CLI is signed out${where}`;
  }
  if (
    !only &&
    !row.account_id &&
    !LOCAL_PROVIDER_IDS.includes(row.provider) &&
    [
      'is signed out',
      'is disabled',
      'is unavailable',
      'has no enabled accounts',
    ].includes(reason)
  ) {
    return noWorker(row);
  }
  return `${label} ${reason}${where}`;
};

/**
 * @typedef {object} NodePolicy
 * @property {ReturnType<typeof offerReader>} offerOf - Last offer of a node
 * @property {ReturnType<typeof hookReader>} hookedOn - Projects with Git hooks
 * @property {Account[]} accounts - This installation's accounts
 * @property {string[]} fallbacks - Provider order
 * @property {number} now - Snapshot time
 * @property {string} [only] - Name of the node a job has to wait for although
 * there are others
 */

/**
 * Repeat the lease's own checks against a node's last offer.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {NodeInfo} node - Matching node
 * @param {NodePolicy} policy - Scheduling state
 * @returns {Promise<string|null>} Why this node leaves the job queued
 */
const refusal = async (deps, row, { id: nodeId, role }, policy) => {
  const { offerOf, hookedOn, fallbacks, now } = policy;
  const offer = await offerOf(nodeId);
  if (!offer) {
    return null;
  }
  if (offer.noGitHooks && row.mode === 'rw') {
    const hooked = await hookedOn(role);
    if (hooked.includes(row.project_id)) {
      return NO_HOOKS;
    }
  }
  const decision = await routeJob(deps, row, nodeId, {
    reported: true,
    nodeId,
    fallbacks,
    reasons: new Map(Object.entries(offer.unavailable)),
    skip: [],
    now,
  });
  if (decision === null) {
    const waits = await lacksModel(deps, row);
    return waits
      ? noModel(row.provider)
      : unavailableReason(row, offer, policy);
  }
  if (!offer.remote || (decision && 'park' in decision)) {
    return null;
  }
  const { satelliteReady, held } = satelliteReadiness(offer.pendingTerms);
  if (!satelliteReady) {
    return row.account_id ? NO_PIN : null;
  }
  const provider = decision ? decision.provider : row.provider;
  const { accountFailover } = schedulingMetadata(row);
  if (satelliteReady(provider, row.account_id, accountFailover === true)) {
    return null;
  }
  return held.size
    ? `${getProvider(provider).label} account terms need review on its node`
    : NO_PIN;
};

/**
 * Only report a refusal when every node that could run the job made one.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {NodeInfo[]} nodes - Live matching nodes
 * @param {NodePolicy} policy - Scheduling state
 * @returns {Promise<string|null>} Blocking reason
 */
export const nodeHold = async (deps, row, nodes, policy) => {
  // A retry waiting for its backoff is not held.
  if (Number(row.available_at) > policy.now) {
    return null;
  }
  let reason = null;
  const lacking = new Set();
  for (const node of nodes) {
    const refused = await refusal(deps, row, node, policy);
    if (!refused) {
      return null;
    }
    // A missing model or agent user only counts when no node has another reason.
    if (refused === NO_HOOKS || refused === noModel(row.provider)) {
      lacking.add(refused);
    } else {
      reason = refused;
    }
  }
  if (reason) {
    return reason;
  }
  if (lacking.size > 1) {
    return noModelWithHooks(row.provider);
  }
  const [only = null] = lacking;
  return only;
};
