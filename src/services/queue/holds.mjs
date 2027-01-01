import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { recentPool } from '#cluster/pool-reading.mjs';
import { POOL_REASON } from '#executor/pool/reasons.mjs';
import { inProjects, whereClause } from '#store/sql.mjs';

import { limitedNow } from '../account-limits.mjs';
import { repairHold } from '../ci-repair-limits.mjs';
import {
  ACCOUNT_COOLDOWN_MS,
  NODE_LOSSES,
  OTHER_NODE_WAIT_MS,
} from '../constants.mjs';
import { jobSearch } from '../job-search.mjs';
import { list, runsAgents } from '../nodes.mjs';
import { isFileProject } from '../projects.mjs';
import { childRoot } from '../review/children.mjs';
import { routeJob } from './fallbacks.mjs';
import { boundToNode } from './job-node.mjs';
import { LANDING } from './landing-wait.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { hookReader, nodeHold, offerReader } from './node-holds.mjs';
import { hasSlotFor, hasSlots, matching, unmatched } from './node-match.mjs';
import { possibleTarget } from './node-target.mjs';
import { runsReader } from './runner-fit.mjs';

/** @import { QueueFilters } from './listing.mjs' */
/** @import { NodePolicy as ImportedNodePolicy } from './node-holds.mjs' */
/** @import { NodeInfo, QueueDeps, Account } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

const USAGE_LIMIT = 'usage limit';
const NO_ROOM = 'every node disk is almost full';

/**
 * @template {unknown[]} A
 * @template R
 * @param {(...args: A) => Promise<R>} read - A read of the store
 * @returns {(...args: A) => Promise<R>} It, run once for each set of arguments
 */
const once = read => {
  /** @type {Map<string, R>} */
  const found = new Map();
  return async (...args) => {
    const key = JSON.stringify(args);
    if (!found.has(key)) {
      const value = await read(...args);
      found.set(key, value);
    }
    return /** @type {R} */ (found.get(key));
  };
};

/**
 * One read-only answer asks for the accounts and each job's project again for
 * every node that refuses it, so read each of them only once.
 *
 * @param {QueueDeps} deps - Queue services
 * @returns {QueueDeps} The services for that answer
 */
const sharedReads = deps => ({
  ...deps,
  accounts: { ...deps.accounts, list: once(deps.accounts.list) },
  projects: { ...deps.projects, get: once(deps.projects.get) },
});

/**
 * @param {QueueDeps} deps - Queue store
 * @param {Row} candidate - Eligible job
 * @param {boolean} paused - Whether all series are paused
 * @returns {Promise<'review series is paused' | 'review autopilot is paused' |
 * Awaited<ReturnType<typeof repairHold>>>} Why the job must wait, or null.
 */
export const reviewHold = async (deps, candidate, paused) => {
  const root = await childRoot(deps, candidate);
  if (root?.review_status === 'paused') {
    return 'review series is paused';
  }
  return root && paused
    ? 'review autopilot is paused'
    : repairHold(deps, candidate);
};

/**
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {number} now - Snapshot time
 * @returns {NodeInfo[]} Executors with a recent heartbeat.
 */
const liveNodes = (nodes, now) =>
  nodes.filter(
    node => runsAgents(node) && now - node.lastSeenAt <= STALE_AFTER_MS
  );

/** @typedef {ImportedNodePolicy} NodePolicy */
/** @typedef {{nodes:NodeInfo[],live:NodeInfo[]}} Fleet All heartbeats, and the executors among them that still report */
/** @typedef {{reason:string,node?:NodeInfo}} Hold Why a job waits, and the one node it waits for */
/** @typedef {{id:string,title:string,provider:string,node:{id:string,name:string},signedOut:boolean,bound:boolean,movable:boolean}} Waiting A job that waits for one node: whether its provider is signed out there, whether its work is saved only there, and whether another node could run it */

/** Jobs named in one answer. The total still counts all of them. */
const NAMED = 5;

/**
 * Why no live node takes a job. With others around, name the one it needs.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {Fleet} fleet - Nodes
 * @param {NodePolicy} policy - Scheduling state
 * @returns {Promise<Hold|null>} Why it waits
 */
const waitsForNode = async (deps, row, { nodes, live }, policy) => {
  const able = matching(live, row);
  const targets = able.filter(node => hasSlotFor(node, row));
  if (!targets.length) {
    return unmatched(row, able, { nodes, live });
  }
  const node = live.length > 1 && targets.length === 1 ? targets[0] : undefined;
  const ready = targets.filter(item => !item.draining);
  if (!ready.length) {
    return {
      reason: node ? `${node.name} is draining` : 'node draining',
      node,
    };
  }
  const roomy = ready.filter(
    item =>
      recentPool(item.stats?.pool, policy.now)?.reason !== POOL_REASON.disk
  );
  if (!roomy.length) {
    return {
      reason: node ? `${node.name}'s disk is almost full` : NO_ROOM,
      node,
    };
  }
  const reason = await nodeHold(deps, row, roomy, {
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
 * @param {ReturnType<typeof offerReader>} [offerOf] - Offers already read
 * @returns {Promise<string | null>} The blocking reason, or null if the job is
 * not stuck.
 */
export const jobHold = async (deps, id, nodes, offerOf) => {
  const row = await deps.store.get(
    "SELECT * FROM jobs WHERE id = ? AND state = 'queued'",
    [id]
  );
  if (!row) {
    return null;
  }
  const now = deps.clock.now();
  const { fallbacks } = await deps.settings.get('swarm');
  const snapshot = sharedReads(deps);
  const accounts = await snapshot.accounts.list();
  const hold = await waitsForNode(
    snapshot,
    row,
    { nodes, live: liveNodes(nodes, now) },
    {
      offerOf: offerOf ?? offerReader(deps),
      hookedOn: hookReader(deps),
      accounts,
      fallbacks,
      now,
      runs: runsReader(snapshot),
    }
  );
  return hold?.reason ?? null;
};

/**
 * Whether a satellite that did not write the reviewed work could take its
 * review now. One that wrote it, or could not run the job, is nothing to wait
 * for.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued review
 * @param {{nodes:NodeInfo[],offerOf:ReturnType<typeof offerReader>,nodeId:string,now:number,authors:Set<string>}} asked
 * Heartbeats and offers, the node that asks, the time and who wrote the work
 * @returns {Promise<boolean>} Whether another node could take it
 */
export const hasOtherNode = async (deps, row, asked) => {
  const { nodes, offerOf, nodeId, now, authors } = asked;
  const others = matching(liveNodes(nodes, now), row).filter(
    node =>
      node.id !== nodeId &&
      !(node.role === 'satellite' && authors.has(node.id)) &&
      !node.draining &&
      hasSlots(node)
  );
  if (!others.length) {
    return false;
  }
  const hold = await jobHold(deps, String(row.id), others, offerOf);
  return !hold;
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
  const { lostOn = [], unfinished } = schedulingMetadata(row);
  const losses = lostOn.filter((/** @type {unknown} */ id) => id === nodeId);
  const now = deps.clock.now();
  if (
    unfinished &&
    !unfinished.fresh &&
    !row.node_affinity &&
    unfinished.node !== nodeId &&
    now < unfinished.until &&
    lostOn.filter((/** @type {unknown} */ id) => id === unfinished.node)
      .length < NODE_LOSSES
  ) {
    const nodes = await list(deps);
    if (liveNodes(nodes, now).some(node => node.id === unfinished.node)) {
      return true;
    }
  }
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
  const sourceKind = String(project?.source_kind);
  const others = matching(liveNodes(nodes, now), row).filter(
    ({ id, role }) =>
      id !== nodeId && !(role === 'satellite' && isFileProject({ sourceKind }))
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
  if (row.node_affinity && !bound && matching(others.live, anywhere).length) {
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
  const fleet = { nodes, live: liveNodes(nodes, now) };
  const { review, fallbacks } = await deps.settings.get('swarm');
  const snapshot = sharedReads(deps);
  const limits = await providerLimits(snapshot, now);
  const runs = runsReader(snapshot);
  const policy = { ...limits, now, fallbacks, runs };
  const waiting = [];
  for (const row of rows) {
    const hold = await holdReason(snapshot, row, fleet, {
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
      const item = await waitingFor(snapshot, row, { ...fleet, node }, policy);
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
    // Waiting for a landing is what was asked for, not a hold to act on.
    ["COALESCE(followup_wait_for, '') <> ?", LANDING],
    project ? ['project_id = ?', project.id] : null,
    inProjects('project_id', query.projectIds),
    jobSearch(query.q),
  ]);
  return deps.store.all(
    `SELECT id, title, project_id, kind, mode, created_by, parent_id, review_root, labels,
      node_affinity, provider, model, effort, node_targets, account_id, metadata, available_at,
      created_at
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
  const targets = matching(fleet.live, row);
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
  const reason = await providerHold(deps, row, {
    ...policy,
    nodeId: ready[0]?.id ?? row.node_affinity ?? '',
  });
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

/** A pin without a hold of its own can run while Automatic jobs wait.
 * @param {Row} row - Queued job
 * @param {string|undefined} hold - What stops its pin
 * @param {Map<string,string>} reasons - Holds of Automatic jobs by provider
 * @returns {string | null} The provider-wide hold that applies to the job.
 */
const sharedHold = (row, hold, reasons) =>
  row.account_id && !hold ? null : (reasons.get(row.provider) ?? null);

/** Allow an eligible fallback to bypass a primary provider hold.
 * @param {QueueDeps} deps - Scheduling services
 * @param {Row} row - Queued job
 * @param {Awaited<ReturnType<typeof providerLimits>> & {now:number,nodeId:string,fallbacks:string[]}} policy - Current availability
 * @returns {Promise<string|null>} Blocking reason
 */
async function providerHold(deps, row, policy) {
  const { limited, reasons, now, nodeId, fallbacks } = policy;
  const metadata = schedulingMetadata(row);
  const hold = await policy.accountHold(row, metadata.accountFailover === true);
  let reason = sharedHold(row, hold, reasons);
  const limitedPin = limited.has(row.account_id) && !metadata.accountFailover;
  if (hold && (!reason || !limitedPin)) {
    return hold;
  }
  if (limitedPin || Number(metadata.usageLimitUntil) > now) {
    reason = USAGE_LIMIT;
  } else if (Number(metadata.providerCooldowns?.[row.provider]) > now) {
    reason = 'provider cooldown';
  }
  if (!reason || !fallbacks.length || row.account_id) {
    return reason;
  }
  const decision = await routeJob(deps, row, nodeId, { ...policy, skip: [] });
  return decision && !('park' in decision) ? null : reason;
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
