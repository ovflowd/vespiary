import { STALE_AFTER_MS } from '#cluster/constants.mjs';

import { limitedNow } from '../account-limits.mjs';
import { ACCOUNT_COOLDOWN_MS } from '../constants.mjs';
import { runsAgents, runsProviderJobs } from '../nodes.mjs';
import { childRoot } from '../review/children.mjs';
import { fromJson, inProjects, jobSearch, whereClause } from '../utils.mjs';
import { routeJob } from './fallbacks.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { nodeHold, offerReader } from './node-holds.mjs';

/** @import { NodeInfo, QueueDeps } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

const USAGE_LIMIT = 'usage limit';

/**
 * @param {QueueDeps} deps - Queue store
 * @param {Row} candidate - Eligible job
 * @param {boolean} paused - Whether all series are paused
 */
export const reviewHold = async (deps, candidate, paused) => {
  const root = await childRoot(deps, candidate);
  if (root?.review_status === 'paused') {
    return 'review series is paused';
  }
  return root && paused ? 'review autopilot is paused' : null;
};

/**
 * Only blame a node when every matching executor is blocked.
 * @param {NodeInfo[]} nodes - Live executors
 * @param {Row} row - Queued job
 */
const matching = (nodes, row) => {
  const labels = /** @type {string[]} */ (fromJson(row.labels, []));
  return nodes.filter(
    node =>
      (!row.node_affinity || node.id === row.node_affinity) &&
      runsProviderJobs(node.platform, row.provider) &&
      labels.every(label => node.labels.includes(label))
  );
};

/**
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {number} now - Snapshot time
 */
const liveNodes = (nodes, now) =>
  nodes.filter(
    node => runsAgents(node) && now - node.lastSeenAt <= STALE_AFTER_MS
  );

/**
 * Why every live node leaves one queued job, when none of them can run it.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Job
 * @param {NodeInfo[]} nodes - Node heartbeats
 */
export const jobHold = async (deps, id, nodes) => {
  const row = await deps.store.get(
    "SELECT * FROM jobs WHERE id = ? AND state = 'queued'",
    [id]
  );
  if (!row) {
    return null;
  }
  const now = deps.clock.now();
  const targets = matching(liveNodes(nodes, now), row);
  const { fallbacks } = await deps.settings.get('swarm');
  const accounts = await deps.accounts.list();
  return nodeHold(
    deps,
    row,
    targets.filter(node => !node.draining),
    { offerOf: offerReader(deps), accounts, fallbacks, now }
  );
};

/**
 * Count each queued job once across all pages of the visible selection.
 * @param {QueueDeps} deps - Scheduling services
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {import('./listing.mjs').QueueFilters} [query] - Request filters
 */
export async function holds(deps, nodes, query = {}) {
  const reasons = /** @type {Record<string,number>} */ ({});
  /** @type {{total:number,reasons:typeof reasons,until?:number}} */
  const held = { total: 0, reasons };
  if (query.state && ![query.state].flat().includes('queued')) {
    return held;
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
  const rows = await deps.store.all(
    `SELECT id, project_id, kind, mode, parent_id, review_root, labels,
      node_affinity, provider, model, effort, node_targets, account_id, metadata, available_at
      FROM jobs ${where}`,
    params
  );
  if (!rows.length) {
    return held;
  }
  const now = deps.clock.now();
  const live = liveNodes(nodes, now);
  const { review, fallbacks } = await deps.settings.get('swarm');
  const limits = await providerLimits(deps, now);
  for (const row of rows) {
    const reason = await holdReason(deps, row, {
      live,
      paused: review.paused,
      limits,
      now,
      fallbacks,
    });
    if (reason) {
      held.total++;
      reasons[reason] = (reasons[reason] ?? 0) + 1;
      const reset =
        limits.resets.get(row.provider) ??
        schedulingMetadata(row).usageLimitUntil;
      if (reason === USAGE_LIMIT && reset > now) {
        held.until = Math.min(held.until ?? Infinity, reset);
      }
    }
  }
  return held;
}

/** Prefer the first blocking gate so totals never double count a job.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Visible queued job
 * @param {{live:NodeInfo[],paused:boolean,limits:Awaited<ReturnType<typeof providerLimits>>,now:number,fallbacks:string[]}} snapshot - Scheduling state
 */
async function holdReason(deps, row, { live, paused, limits, now, fallbacks }) {
  const review = await reviewHold(deps, row, paused);
  if (review) {
    return review;
  }
  const targets = matching(live, row);
  const ready = targets.filter(node => !node.draining);
  if (targets.length && !ready.length) {
    return 'node draining';
  }
  if (
    ready.length &&
    ready.every(node => node.stats.waitingForMemory === true)
  ) {
    return 'memory pressure';
  }
  const provider = await providerHold(deps, row, {
    ...limits,
    now,
    fallbacks,
    nodeId: ready[0]?.id ?? row.node_affinity ?? '',
  });
  return provider ?? nodeHold(deps, row, ready, { ...limits, now, fallbacks });
}

/** Distinguish recent errors from account and usage-window resets.
 * @param {QueueDeps} deps - Account picker
 * @param {number} now - Snapshot time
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
  };
}

/** A pin without a hold of its own can run while Automatic jobs wait.
 * @param {Row} row - Queued job
 * @param {string|undefined} hold - What stops its pin
 * @param {Map<string,string>} reasons - Holds of Automatic jobs by provider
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
