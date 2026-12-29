import { inProjects, whereClause } from '#store/sql.mjs';

import { limitedNow } from '../account-limits.mjs';
import {
  ACCOUNT_COOLDOWN_MS,
  NODE_LOSSES,
  OTHER_NODE_WAIT_MS,
} from '../constants.mjs';
import { jobSearch } from '../job-search.mjs';
import { list, platformSkips, runsAgents } from '../nodes.mjs';
import { childRoot } from '../review/children.mjs';
import { routeJob } from './fallbacks.mjs';
import { liveNodes, matching, online } from './fleet.mjs';
import { boundToNode } from './job-node.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { hookReader, nodeHold, noWorker, offerReader } from './node-holds.mjs';
import { possibleTarget } from './node-target.mjs';
import { signingPath } from './signed-candidate.mjs';
import { targetReady } from './target-readiness.mjs';

/** @import { QueueFilters } from './listing.mjs' */
/** @import { NodePolicy as ImportedNodePolicy } from './node-holds.mjs' */
/** @import { NodeInfo, QueueDeps, Account } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

const USAGE_LIMIT = 'usage limit';

/**
 * @param {QueueDeps} deps - Queue store
 * @param {Row} candidate - Eligible job
 * @param {boolean} paused - Whether all series are paused
 * @returns {Promise<'review series is paused' | 'review autopilot is paused' |
 * null>} Why the review must wait, or null.
 */
export const reviewHold = async (deps, candidate, paused) => {
  const root = await childRoot(deps, candidate);
  if (root?.review_status === 'paused') {
    return 'review series is paused';
  }
  return root && paused ? 'review autopilot is paused' : null;
};

/** @typedef {ImportedNodePolicy} NodePolicy */
/** @typedef {{nodes:NodeInfo[],live:NodeInfo[]}} Fleet All heartbeats, and the executors among them that still report */
/** @typedef {{reason:string,node?:NodeInfo}} Hold Why a job waits, and the one node it waits for */
/** @typedef {{id:string,title:string,provider:string,node:{id:string,name:string},signedOut:boolean,bound:boolean,movable:boolean}} Waiting A job that waits for one node: whether its provider is signed out there, whether its work is saved only there, and whether another node could run it */

/** Jobs named in one answer. The total still counts all of them. */
const NAMED = 5;

/**
 * @param {Row} row - Waiting job
 * @param {Fleet} fleet - Worker heartbeats
 * @param {number} now - Snapshot time
 * @returns {Hold|null} Why no node matches the job
 */
const noMatchingNode = (row, { nodes, live }, now) => {
  const node = nodes.find(item => item.id === row.node_affinity);
  if (node && !live.includes(node)) {
    const state =
      runsAgents(node) && !online(node, now) ? 'is offline' : 'runs no jobs';
    return { reason: `${node.name} ${state}`, node };
  }
  if (row.node_affinity || !nodes.length) {
    return null;
  }
  const available = matching(
    nodes.filter(item => online(item, now)),
    row
  );
  const zeroCapacity =
    available.length && available.every(item => !live.includes(item));
  return {
    reason: zeroCapacity ? 'no matching node has job capacity' : noWorker(row),
  };
};

/**
 * Why no live node takes a job. With others around, name the one it needs.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {Fleet} fleet - Nodes
 * @param {NodePolicy} policy - Scheduling state
 * @returns {Promise<Hold|null>} Why it waits
 */
const waitsForNode = async (deps, row, { nodes, live }, policy) => {
  if (Number(row.available_at) > policy.now) {
    return null;
  }
  const targets = matching(live, row, true);
  if (!targets.length) {
    return noMatchingNode(row, { nodes, live }, policy.now);
  }
  const node = live.length > 1 && targets.length === 1 ? targets[0] : undefined;
  const ready = targets.filter(item => !item.draining);
  if (!ready.length) {
    return {
      reason: node ? `${node.name} is draining` : 'node draining',
      node,
    };
  }
  const reason = await nodeHold(deps, row, ready, {
    ...policy,
    only: node?.name,
  });
  return reason ? { reason, node } : null;
};

/**
 * Why every live node leaves one queued job, when none of them can run it.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Job
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @returns {Promise<string | null>} The blocking reason, or null if the job is
 * not stuck.
 */
export const jobHold = async (deps, id, nodes) => {
  const row = await deps.store.get(
    `SELECT jobs.*, (SELECT source_kind FROM projects WHERE id=jobs.project_id) AS source_kind
      FROM jobs WHERE id = ? AND state = 'queued'`,
    [id]
  );
  if (!row) {
    return null;
  }
  const now = deps.clock.now();
  const { fallbacks, maxConcurrentJobs } = await deps.settings.get('swarm');
  const accounts = await deps.accounts.list();
  const policy = {
    offerOf: offerReader(deps),
    hookedOn: hookReader(deps),
    accounts,
    fallbacks,
    now,
  };
  const signs = await signingPath(deps, row, nodes, policy);
  if (signs) {
    return null;
  }
  const hold = await waitsForNode(
    deps,
    row,
    { nodes, live: liveNodes(nodes, now, maxConcurrentJobs) },
    policy
  );
  return hold?.reason ?? null;
};

/**
 * Whether a job that lost its connection on a node more than once leaves the
 * node alone for now, since another one can run it.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {string} nodeId - Node that asks for work
 * @returns {Promise<boolean>} True while it waits for the other node
 */
export const avoidsNode = async (deps, row, nodeId) => {
  const { lostOn = [] } = schedulingMetadata(row);
  const losses = lostOn.filter((/** @type {unknown} */ id) => id === nodeId);
  const now = deps.clock.now();
  if (
    losses.length < NODE_LOSSES ||
    now >= Number(row.available_at ?? row.updated_at) + OTHER_NODE_WAIT_MS
  ) {
    return false;
  }
  const nodes = await list(deps);
  const project = await deps.store.get(
    'SELECT source_kind FROM projects WHERE id = ?',
    [row.project_id]
  );
  const { maxConcurrentJobs } = await deps.settings.get('swarm');
  const live = liveNodes(nodes, now, maxConcurrentJobs);
  const candidate = { ...row, source_kind: String(project?.source_kind) };
  const others = matching(live, candidate, true).filter(
    node => node.id !== nodeId
  );
  if (!others.length) {
    return false;
  }
  const hold = await jobHold(deps, String(row.id), others);
  return !hold;
};

/**
 * What a person can do about a job that waits for one node.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {Fleet & {node:NodeInfo}} fleet - Nodes, and the one it waits for
 * @param {NodePolicy} policy - Scheduling state
 * @returns {Promise<Waiting>} The job, its node and the ways out
 */
const waitingFor = async (deps, row, { nodes, live, node }, policy) => {
  const offer = await policy.offerOf(node.id);
  const bound = await boundToNode(deps, row);
  const anywhere = { ...row, node_affinity: null };
  const others = {
    nodes,
    live: live.filter(item => item.id !== node.id),
  };
  let movable = false;
  if (
    row.node_affinity &&
    !bound &&
    matching(others.live, anywhere, true).length
  ) {
    const target = await possibleTarget(deps, row, null);
    const elsewhere = { ...anywhere, ...target };
    const hold = await waitsForNode(deps, elsewhere, others, policy);
    movable = target !== null && !hold;
  }
  return {
    id: row.id,
    title: row.title,
    provider: row.provider,
    node: { id: node.id, name: node.name },
    signedOut:
      live.includes(node) &&
      offer?.unavailable[row.provider] === 'is signed out',
    bound,
    movable,
  };
};

/**
 * Count each queued job once across all pages of the visible selection.
 * @param {QueueDeps} deps - Scheduling services
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {QueueFilters} [query] - Request filters
 * @returns {Promise<{ total: number, reasons: Record<string, number>, until?:
 * number, waiting?: Waiting[] }>} How many jobs are held and why.
 */
export async function holds(deps, nodes, query = {}) {
  const reasons = /** @type {Record<string,number>} */ ({});
  /** @type {{total:number,reasons:typeof reasons,until?:number,waiting?:Waiting[]}} */
  const held = { total: 0, reasons };
  const rows = await queuedRows(deps, query);
  if (!rows.length) {
    return held;
  }
  const now = deps.clock.now();
  const { review, fallbacks, maxConcurrentJobs } =
    await deps.settings.get('swarm');
  const fleet = { nodes, live: liveNodes(nodes, now, maxConcurrentJobs) };
  const limits = await providerLimits(deps, now);
  const policy = { ...limits, now, fallbacks };
  const waiting = [];
  for (const row of rows) {
    const hold = await holdReason(deps, row, fleet, {
      ...policy,
      paused: review.paused,
    });
    if (!hold) {
      continue;
    }
    const { reason, node } = hold;
    held.total++;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (node && waiting.length < NAMED) {
      const item = await waitingFor(deps, row, { ...fleet, node }, policy);
      waiting.push(item);
    }
    const reset =
      limits.resets.get(row.provider) ??
      schedulingMetadata(row).usageLimitUntil;
    if (reason === USAGE_LIMIT && reset > now) {
      held.until = Math.min(held.until ?? Infinity, reset);
    }
  }
  return waiting.length ? { ...held, waiting } : held;
}

/**
 * @param {QueueDeps} deps - Store
 * @param {QueueFilters} query - Request filters
 * @returns {Promise<Row[]>} Queued jobs of the visible selection
 */
const queuedRows = async (deps, query) => {
  if (query.state && ![query.state].flat().includes('queued')) {
    return [];
  }
  let project;
  if (query.project) {
    project = await deps.projects.get(query.project);
  }
  const { where, params } = whereClause([
    ["state = 'queued'"],
    project ? ['project_id = ?', project.id] : null,
    inProjects('project_id', query.projectIds),
    jobSearch(query.q),
  ]);
  return deps.store.all(
    `SELECT id, title, project_id, kind, mode, parent_id, review_root, created_by, labels,
      (SELECT source_kind FROM projects WHERE id=jobs.project_id) AS source_kind,
      node_affinity, provider, model, effort, node_targets, account_id, metadata, available_at, automatic_provider
      FROM jobs ${where}`,
    params
  );
};

/** Prefer the first blocking gate so totals never double count a job.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Visible queued job
 * @param {Fleet} fleet - Nodes
 * @param {Awaited<ReturnType<typeof providerLimits>> & {paused:boolean,now:number,fallbacks:string[]}} snapshot - Scheduling state
 * @returns {Promise<Hold|null>} Why it waits
 */
async function holdReason(deps, row, fleet, { paused, ...policy }) {
  const review = await reviewHold(deps, row, paused);
  if (review) {
    return { reason: review };
  }
  const signs = await signingPath(deps, row, fleet.nodes, policy);
  if (signs) {
    return null;
  }
  const targets = matching(fleet.live, row, true);
  const ready = targets.filter(node => !node.draining);
  const node = await waitsForNode(deps, row, fleet, policy);
  if (node && !ready.length) {
    return node;
  }
  if (
    ready.length &&
    ready.every(({ stats }) => stats.waitingForMemory === true)
  ) {
    return { reason: 'memory pressure' };
  }
  const reason = await providerHold(deps, row, policy, ready);
  return reason ? { reason } : node;
}

/** Distinguish recent errors from account and usage-window resets.
 * @param {QueueDeps} deps - Account picker
 * @param {number} now - Snapshot time
 * @returns {Promise<{ limited: Set<string>, reasons: Map<any, any>, resets:
 * Map<any, any>, accounts: Account[], accountHold: ReturnType<typeof
 * accountHolds>, offerOf: ReturnType<typeof offerReader>,
 * hookedOn: ReturnType<typeof hookReader> }>} The provider and
 * account limits of this snapshot.
 */
async function providerLimits(deps, now) {
  const accounts = await deps.accounts.list();
  const limited = new Set(
    accounts.filter(a => limitedNow(a, now)).map(a => a.id)
  );
  const reasons = new Map();
  const resets = new Map();
  for (const provider of new Set(accounts.map(a => a.provider))) {
    const { reason, until } = await deps.accounts.resolve(provider);
    if (reason) {
      const cooling = accounts.some(
        a =>
          a.provider === provider &&
          !limited.has(a.id) &&
          a.lastErrorAt !== null &&
          now - a.lastErrorAt < ACCOUNT_COOLDOWN_MS
      );
      const detail = until === undefined ? reason : USAGE_LIMIT;
      resets.set(provider, until);
      reasons.set(provider, cooling ? 'provider cooldown' : detail);
    }
  }
  return {
    limited,
    reasons,
    resets,
    accounts,
    accountHold: accountHolds(deps),
    offerOf: offerReader(deps),
    hookedOn: hookReader(deps),
  };
}

/** Resolve provider and account cooldowns for this job.
 * @param {Row} row - Queued job
 * @param {string|undefined} hold - What stops its pin
 * @param {Awaited<ReturnType<typeof providerLimits>> & NodePolicy} policy - Current availability
 * @returns {string|null} Blocking reason
 */
function cooldownReason(row, hold, { now, limited, reasons }) {
  const metadata = schedulingMetadata(row);
  const reason =
    row.account_id && !hold ? null : (reasons.get(row.provider) ?? null);
  const limitedPin = limited.has(row.account_id) && !metadata.accountFailover;
  if (hold && (!reason || !limitedPin)) {
    return hold;
  }
  if (limitedPin || Number(metadata.usageLimitUntil) > now) {
    return USAGE_LIMIT;
  }
  return Number(metadata.providerCooldowns?.[row.provider]) > now
    ? 'provider cooldown'
    : reason;
}

/** Allow an eligible fallback to bypass a primary provider hold.
 * @param {QueueDeps} deps - Scheduling services
 * @param {Row} row - Queued job
 * @param {Awaited<ReturnType<typeof providerLimits>> & NodePolicy} policy - Current availability
 * @param {NodeInfo[]} ready - Matching live workers that are taking jobs
 * @returns {Promise<string|null>} Blocking reason
 */
async function providerHold(deps, row, policy, ready) {
  const metadata = schedulingMetadata(row);
  const hold = await policy.accountHold(row, metadata.accountFailover === true);
  const reason = cooldownReason(row, hold, policy);
  if (!reason) {
    return null;
  }
  if (!ready.length) {
    const possible = await localFallback(deps, row, policy);
    return possible ? null : reason;
  }
  for (const worker of ready) {
    const offer = await policy.offerOf(worker.id);
    if (offer && Number(row.available_at) <= policy.now) {
      const refusal = await nodeHold(deps, row, [worker], policy);
      if (!refusal) {
        return null;
      }
    } else {
      const possible = await localFallback(deps, row, policy, worker);
      if (possible) {
        return null;
      }
    }
  }
  return reason;
}

/**
 * @param {QueueDeps} deps - Scheduling services
 * @param {Row} row - Waiting job
 * @param {NodePolicy & {reasons:Map<string,string>}} policy - Primary account availability
 * @param {NodeInfo} [worker] - Candidate node, when registered
 * @returns {Promise<boolean>} Whether a configured fallback is available
 */
async function localFallback(deps, row, policy, worker) {
  if (
    worker?.role === 'satellite' ||
    !policy.fallbacks.length ||
    row.account_id
  ) {
    return false;
  }
  const nodeId = worker?.id ?? row.node_affinity ?? '';
  const decision = await routeJob(deps, { ...row }, nodeId, {
    ...policy,
    nodeId,
    skip: platformSkips(worker),
    /** @param {Row} target - Candidate fallback
     * @returns {Promise<boolean>} Whether this account can run now */
    ready: target => targetReady(deps, {}, target),
  });
  return Boolean(decision && !('park' in decision));
}

/** Share credential and window reads across all jobs in a queue snapshot.
 * @param {QueueDeps} deps - Queue services
 * @returns {(row: Row, accountFailover: boolean) => Promise<string |
 * undefined>} A cached lookup of what blocks a pinned job.
 */
function accountHolds(deps) {
  const cache = new Map();
  /** @param {Row} row - Job
   * @param {boolean} accountFailover - Soft pin
   * @returns {Promise<string|undefined>} Blocking reason
   */
  return async (row, accountFailover) => {
    // Unpinned jobs already have the provider-wide resolution.
    if (!row.account_id) {
      return undefined;
    }
    const key = JSON.stringify([row.provider, row.account_id, accountFailover]);
    if (!cache.has(key)) {
      const selected = await deps.accounts.resolve(row.provider, {
        pinned: row.account_id,
        accountFailover,
      });
      cache.set(key, selected.reason);
    }
    return cache.get(key);
  };
}
