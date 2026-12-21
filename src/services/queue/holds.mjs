import { STALE_AFTER_MS } from '#cluster/constants.mjs';

import { limitedNow } from '../account-limits.mjs';
import { ACCOUNT_COOLDOWN_MS } from '../constants.mjs';
import { runsAgents, runsProviderJobs } from '../nodes.mjs';
import { childRoot } from '../review/children.mjs';
import { fromJson, inProjects, jobSearch, whereClause } from '../utils.mjs';
import { routeJob } from './fallbacks.mjs';
import { schedulingMetadata } from './metadata.mjs';

/** @import { NodeInfo, QueueDeps } from '../types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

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
 * Count each queued job once across all pages of the visible selection.
 * @param {QueueDeps} deps - Scheduling services
 * @param {NodeInfo[]} nodes - Node heartbeats
 * @param {import('./listing.mjs').QueueFilters} [query] - Request filters
 */
export async function holds(deps, nodes, query = {}) {
  const reasons = /** @type {Record<string,number>} */ ({});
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
  const live = nodes.filter(
    node => runsAgents(node) && now - node.lastSeenAt <= STALE_AFTER_MS
  );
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
  return providerHold(deps, row, {
    ...limits,
    now,
    fallbacks,
    nodeId: ready[0]?.id ?? row.node_affinity ?? '',
  });
}

/** Distinguish recent errors from account and usage-window resets.
 * @param {QueueDeps} deps - Account picker
 * @param {number} now - Snapshot time
 */
async function providerLimits(deps, now) {
  const accounts = await deps.accounts.list({ enabled: true });
  const limited = new Set(
    accounts.filter(a => limitedNow(a, now)).map(a => a.id)
  );
  const reasons = new Map();
  for (const provider of new Set(accounts.map(a => a.provider))) {
    const free = await deps.accounts.candidates(provider);
    if (!free.length) {
      const cooling = accounts.some(
        a =>
          a.provider === provider &&
          !limited.has(a.id) &&
          a.lastErrorAt !== null &&
          now - a.lastErrorAt < ACCOUNT_COOLDOWN_MS
      );
      reasons.set(provider, cooling ? 'provider cooldown' : 'usage limit');
    }
  }
  return { limited, reasons };
}

/** Allow an eligible fallback to bypass a primary provider hold.
 * @param {QueueDeps} deps - Scheduling services
 * @param {Row} row - Queued job
 * @param {Awaited<ReturnType<typeof providerLimits>> & {now:number,nodeId:string,fallbacks:string[]}} policy - Current availability
 * @returns {Promise<string|null>} Blocking reason
 */
async function providerHold(deps, row, policy) {
  const { limited, reasons, now, nodeId, fallbacks } = policy;
  const metadata = schedulingMetadata(row);
  let reason = reasons.get(row.provider) ?? null;
  if (limited.has(row.account_id) || Number(metadata.usageLimitUntil) > now) {
    reason = 'usage limit';
  } else if (Number(metadata.providerCooldowns?.[row.provider]) > now) {
    reason = 'provider cooldown';
  }
  if (!reason || !fallbacks.length || row.account_id) {
    return reason;
  }
  const decision = await routeJob(deps, row, nodeId, { ...policy, skip: [] });
  return decision && !('park' in decision) ? null : reason;
}
