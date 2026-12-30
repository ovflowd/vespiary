import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { getProvider } from '#providers/registry.mjs';

import { LEASE_OFFERS } from '../constants.mjs';
import { getValue, setValue } from '../kv.mjs';
import { platformSkips } from '../nodes.mjs';
import { offeredReasons } from './availability.mjs';
import { earlyFallback, routeJob } from './fallbacks.mjs';
import { hookProjects } from './git-hooks.mjs';
import { fullProviders } from './lease/room.mjs';
import { noRefusalTarget } from './refusal-targets.mjs';
import { lacksModel, NO_PIN, targetHold } from './target-readiness.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Account, LeaseRequest, NodeInfo, QueueDeps } from '../types.d.ts' */

/** @typedef {{reason:string,replacement?:true}} NodeHold */

/**
 * @typedef {object} LeaseOffer
 * @property {Record<string,string>} unavailable - Providers the node cannot run
 * @property {boolean} [reportsAvailability] - Whether the worker sent provider exclusions
 * @property {LeaseRequest['providerLimits']} [providerLimits] - Concurrent jobs allowed per provider
 * @property {boolean} remote - A satellite, which picks from its own accounts
 * @property {string[]} [pendingTerms] - Its account targets, if it sends them
 * @property {boolean} [noGitHooks] - It has no agent user to run Git hooks
 */

/** @param {Row} row - Waiting job
 * @returns {string} Action for a provider with no worker */
export const noWorker = row =>
  `No matching node taking jobs can run ${getProvider(row.provider).label}. Enable it and sign in on a matching worker or change the job provider.`;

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
  if (
    !request.unavailable &&
    !signedOut &&
    !noFileProjects &&
    !request.providerLimits
  ) {
    return;
  }
  /** @type {LeaseOffer} */
  const offer = {
    unavailable: Object.fromEntries(offeredReasons(request)),
    reportsAvailability: Boolean(request.unavailable),
    remote: Boolean(noFileProjects),
    pendingTerms,
    providerLimits: request.providerLimits,
    noGitHooks,
  };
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
 * @param {boolean} [allowBusy] - Ignore occupied slots when selecting a target to queue
 * @returns {(nodeId: string) => Promise<(LeaseOffer & {full:string[]}) | undefined>} A cached
 * reader of node offers.
 */
export const offerReader = (deps, allowBusy = false) => {
  /** @type {Map<string, (LeaseOffer & {full:string[]}) | undefined>} */
  const cache = new Map();
  /**
   * @param {string} nodeId - Node
   * @returns {Promise<(LeaseOffer & {full:string[]}) | undefined>} The node's last offer, if it
   * sent one.
   */
  return async nodeId => {
    if (!cache.has(nodeId)) {
      /** @type {LeaseOffer|undefined} */
      const offer = await getValue(deps, LEASE_OFFERS, nodeId);
      // Zero-slot providers are still excluded by the recorded offer.
      const full = await fullProviders(deps, {
        nodeId,
        providerLimits: allowBusy ? undefined : offer?.providerLimits,
      });
      cache.set(nodeId, offer && { ...offer, full });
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
 * @returns {Promise<string|NodeHold|null>} Why this node leaves the job queued
 */
const refusal = async (deps, row, node, policy) => {
  const { id: nodeId, role } = node;
  const { offerOf, hookedOn, fallbacks, now } = policy;
  const offered = await offerOf(nodeId);
  const skip = platformSkips(node);
  const unsupported = skip.includes(row.provider);
  if (!offered && !unsupported) {
    return null;
  }
  /** @type {LeaseOffer} */
  const offer = offered ?? { unavailable: {}, remote: role === 'satellite' };
  const missingHooks = await lacksHooks(row, offer, role, hookedOn);
  if (missingHooks) {
    return NO_HOOKS;
  }
  const { satelliteReady, held } = satelliteReadiness(offer.pendingTerms);
  const request = { satelliteReady, noFileProjects: offer.remote };
  const reasons = new Map(Object.entries(offer.unavailable));
  for (const provider of skip) {
    reasons.set(provider, 'is unavailable');
  }
  if (offered?.full.includes(row.provider) && !reasons.has(row.provider)) {
    return `${getProvider(row.provider).label} has no free provider slot`;
  }
  const candidate = { ...row };
  /** @type {string|NodeHold|null|undefined} */
  let accountHold;
  const decision = await routeJob(deps, candidate, nodeId, {
    reported: offer.reportsAvailability === true,
    nodeId,
    localAccounts: !offer.remote,
    fallbacks,
    reasons,
    skip: [...skip, ...(offered?.full ?? [])],
    now,
    /** @param {Row} target - Candidate target
     * @returns {Promise<string|null>} Why this account must wait */
    hold: async target => {
      const reason = await targetHold(deps, request, target, { held });
      // The lease also remembers the first eligible candidate that has a hold.
      accountHold ??=
        reason &&
        (target === candidate ? reason : { reason, replacement: true });
      return reason;
    },
  });
  if (decision === null) {
    return refusalReason(
      deps,
      candidate,
      { ...offer, unavailable: Object.fromEntries(reasons) },
      { policy, hold: accountHold }
    );
  }
  return routedHold(deps, candidate, decision, { request, held });
};

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Effective job target
 * @param {NonNullable<Awaited<ReturnType<typeof routeJob>>>} decision - Lease route
 * @param {{request:Parameters<typeof targetHold>[1],held:Set<string>}} offer - Worker offer and terms holds
 * @returns {Promise<string|null>} Whether the selected route needs a queue hold
 */
async function routedHold(deps, row, decision, { request, held }) {
  if (decision === false) {
    return targetHold(deps, request, row, { held });
  }
  return 'park' in decision && decision.park === noRefusalTarget
    ? noRefusalTarget
    : null;
}

/** @param {Row} row - Queued job
 * @param {LeaseOffer} offer - Worker's last offer
 * @param {NodeInfo['role']} role - Worker role
 * @param {NodePolicy['hookedOn']} hookedOn - Projects requiring hooks
 * @returns {Promise<boolean>} Whether this job requires hooks the worker cannot run
 */
async function lacksHooks(row, offer, role, hookedOn) {
  if (!offer.noGitHooks || row.mode !== 'rw') {
    return false;
  }
  const hooked = await hookedOn(role);
  return hooked.includes(row.project_id);
}

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Effective job target
 * @param {LeaseOffer} offer - Provider exclusions on the node
 * @param {{policy:NodePolicy,hold:string|NodeHold|null|undefined}} options - Scheduling state and account refusal
 * @returns {Promise<string|NodeHold>} The reason the offer could not run the job
 */
async function refusalReason(deps, row, offer, { policy, hold }) {
  if (earlyFallback(row, policy.now)) {
    return 'usage limit';
  }
  if (hold) {
    return hold;
  }
  const waits = await lacksModel(deps, row);
  return waits
    ? noModel(row.provider)
    : (unavailableReason(row, offer, policy) ??
        `${getProvider(row.provider).label} has no eligible target on its node`);
}

/**
 * Only report a refusal when every node that could run the job made one.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {NodeInfo[]} nodes - Live matching nodes
 * @param {NodePolicy} policy - Scheduling state
 * @returns {Promise<NodeHold|null>} Blocking reason
 */
export const nodeHold = async (deps, row, nodes, policy) => {
  // A retry waiting for its backoff is not held.
  if (
    Number(row.available_at) > policy.now &&
    !earlyFallback(row, policy.now)
  ) {
    return null;
  }
  /** @type {NodeHold|null} */
  let hold = null;
  let exhausted = 0;
  const lacking = new Set();
  for (const node of nodes) {
    const refused = await refusal(deps, row, node, policy);
    if (!refused) {
      return null;
    }
    // A missing model or agent user only counts when no node has another reason.
    if (typeof refused !== 'string') {
      hold = refused;
    } else if (refused === noRefusalTarget) {
      exhausted++;
    } else if (refused === NO_HOOKS || refused === noModel(row.provider)) {
      lacking.add(refused);
    } else if (!hold?.replacement) {
      hold = { reason: refused };
    }
  }
  return hold ?? remainingHold(row, lacking, exhausted, nodes.length);
};

/** @param {Row} row - Queued job
 * @param {Set<string>} lacking - Missing hook or model support
 * @param {number} exhausted - Nodes with no independent target
 * @param {number} total - Matching nodes
 * @returns {NodeHold|null} The hold when no account or provider supplied one */
function remainingHold(row, lacking, exhausted, total) {
  if (exhausted === total && exhausted > 0) {
    return { reason: noRefusalTarget };
  }
  if (lacking.size > 1) {
    return { reason: noModelWithHooks(row.provider) };
  }
  const [only = null] = lacking;
  return only ? { reason: only } : null;
}
