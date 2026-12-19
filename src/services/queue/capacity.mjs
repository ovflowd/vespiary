import { modelId, providerId } from '#config/fields.mjs';
import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { validReset } from '#providers/limits.mjs';

import { toJson } from '../utils.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { eligibleAccount } from './model.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {QueueDeps} from '../types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {routeJob} from './fallbacks.mjs' */

/**
 * More specific chains override, but no narrower scope may widen access.
 * @param {Settings['swarm']} swarm - Policy
 * @param {Row} row - Job
 */
export const policyFor = (swarm, row) => {
  const project = swarm.projectPolicies?.[row.project_id];
  const job = swarm.jobPolicies?.[row.id];
  const chain = job?.fallbacks ?? project?.fallbacks ?? swarm.fallbacks;
  const original = schedulingMetadata(row).fallback?.original;
  const primary = providerId.safeParse(original?.provider);
  const model = modelId.safeParse(original?.model);
  const targets = [...chain];
  if (primary.success && primary.data !== row.provider) {
    targets.push(
      model.success ? `${primary.data}:${model.data}` : primary.data
    );
  }
  return {
    chain: targets,
    /** @param {string} provider - Provider to check */
    allowed: (/** @type {string} */ provider) =>
      [swarm, project, job].every(
        p =>
          !p?.allowedProviders || p.allowedProviders.some(id => id === provider)
      ),
  };
};

/**
 * @param {Row} candidate - Job
 * @param {import('../types.d.ts').Account[]} accounts - Enabled accounts
 * @param {Parameters<typeof routeJob>[2]} options - Policy
 */
const waitingResets = (candidate, accounts, options) => {
  const { now } = options;
  const metadata = schedulingMetadata(candidate);
  const { chain, allowed } = policyFor(options.swarm, candidate);
  const ids = candidate.account_id
    ? [candidate.provider]
    : [candidate.provider, ...chain.map(spec => spec.split(/[:@]/)[0])];
  return ids
    .filter(allowed)
    .map(id => {
      const accountTimes = accounts
        .filter(
          a =>
            a.provider === id &&
            (!candidate.account_id || candidate.account_id === a.id)
        )
        .map(a => a.cooldownUntil ?? 0);
      return Math.max(
        metadata.providerCooldowns?.[id] ?? 0,
        accountTimes.length ? Math.min(...accountTimes) : 0
      );
    })
    .filter(time => time > now && validReset(time, now) !== null);
};

/**
 * @param {Row} previous - Previous verification wait
 * @param {string} id - Target on this node
 * @param {number} now - Lease time
 */
const verificationDeadline = (previous, id, now) => {
  const saved =
    previous?.targets?.[id] ??
    (Array.isArray(previous?.providers) && previous.providers.includes(id)
      ? previous
      : null);
  const since = Number.isSafeInteger(saved?.since) ? saved.since : now;
  const interval = 15 * MINUTE_MS;
  const until = since + (Math.floor((now - since) / interval) + 1) * interval;
  return { since, until };
};

/**
 * Alert only the node that wins the transition to parked.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Waiting job
 * @param {number} now - Lease time
 * @param {string} text - Verification failure
 */
const parkUnverified = async (deps, row, now, text) => {
  const result = await deps.store.run(
    "UPDATE jobs SET state='parked', error=?,finished_at=?,updated_at=? WHERE id=? AND state='queued'",
    [text, now, now, row.id]
  );
  if (result.changes) {
    await deps.tx.append(
      'alert',
      { kind: 'job', id: row.id },
      { kind: 'provider.unverified', level: 'error', text }
    );
  }
};

/**
 * Only a positive check can end another node's wait.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Waiting job
 * @param {Parameters<typeof routeJob>[2]} options - Node report
 * @param {{id:string, exclusion:string|undefined}} target - This node's reason
 */
const verificationStatus = async (deps, row, options, { id, exclusion }) => {
  if (exclusion === 'is unverified') {
    return 'unverified';
  }
  const available = !exclusion || exclusion === 'has no free slots';
  if (
    available ||
    exclusion === 'is signed out' ||
    exclusion === 'is unavailable'
  ) {
    const eligible = await eligibleAccount(deps, row, id, options);
    if (!eligible) {
      return 'unverified';
    }
    if (available && options.remote !== null) {
      return 'verified';
    }
  }
  return 'unknown';
};

/**
 * Disabled providers count towards escalation but need no probes.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Waiting job
 * @param {Parameters<typeof routeJob>[2]} options - Node report
 * @param {{reason:string,ids:Set<string>}} report - Current exclusion and allowed targets
 */
const verificationTargets = async (deps, row, options, { reason, ids }) => {
  const { now, reasons } = options;
  const previous = schedulingMetadata(row).waitingForCapacity;
  const saved = previous?.targets ?? {};
  /** @type {Record<string,{since:number,until:number}>} */
  const targets = {};
  /** @type {Record<string,number>} */
  const disabledSince = {};
  const providers = [];
  for (const id of ids) {
    const exclusion = id === row.provider ? reason : reasons.get(id);
    const status = await verificationStatus(deps, row, options, {
      id,
      exclusion,
    });
    if (status === 'unverified') {
      targets[id] = verificationDeadline(previous, id, now);
      providers.push(id);
    } else if (status === 'unknown' && Number.isSafeInteger(saved[id]?.since)) {
      targets[id] = saved[id];
    } else if (status === 'unknown') {
      // A verified but occupied node clears this clock. Other nodes cannot
      // restart it by alternating disabled and unavailable reports.
      const start = previous?.disabledSince?.[id];
      if (Number.isSafeInteger(start)) {
        disabledSince[id] = start;
      } else if (exclusion === 'is disabled') {
        disabledSince[id] = now;
      }
    }
  }
  return { targets, disabledSince, providers };
};

/**
 * Collect each target's deadline across node reports and daemon restarts.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Waiting job
 * @param {Parameters<typeof routeJob>[2]} options - Node report
 * @param {string} reason - Current provider's exclusion
 */
const verificationWait = async (deps, row, options, reason) => {
  if (reason === 'invalid provider policy') {
    return;
  }
  const { now } = options;
  const { allowed, chain } = policyFor(options.swarm, row);
  const ids = new Set(
    [
      row.provider,
      ...(row.account_id ? [] : chain.map(s => s.split(/[:@]/)[0])),
    ].filter(allowed)
  );
  const { targets, disabledSince, providers } = await verificationTargets(
    deps,
    row,
    options,
    { reason, ids }
  );
  const waiting = Object.keys(targets);
  if (!waiting.length) {
    return;
  }
  const disabled = Object.values(disabledSince);
  const since = Math.max(...waiting.map(id => targets[id].since), ...disabled);
  const until = Math.min(...waiting.map(id => targets[id].until));
  const text = `waiting for verification of ${waiting.join(', ')}`;
  if (
    now - since >= 2 * HOUR_MS &&
    waiting.length + disabled.length === ids.size
  ) {
    await parkUnverified(deps, row, now, text);
    return null;
  }
  const timing =
    until <= now
      ? 'probe overdue'
      : `probing at ${new Date(until).toISOString().slice(11, 16)}`;
  return {
    reason: `${text} (${timing})`,
    until,
    since,
    providers,
    disabledSince,
    targets,
  };
};

/**
 * @param {QueueDeps} deps - Queue services
 * @param {Row} candidate - Waiting job
 * @param {Parameters<typeof routeJob>[2]} options - Policy
 * @param {string} reason - Current provider's exclusion
 */
export const recordWait = async (deps, candidate, options, reason) => {
  const metadata = schedulingMetadata(candidate);
  const accounts = await deps.accounts.list({ enabled: true });
  const resets = waitingResets(candidate, accounts, options);
  const verification = await verificationWait(deps, candidate, options, reason);
  if (verification === null) {
    return;
  }
  // Each executor throttles its own probes against its own credentials.
  if (verification) {
    for (const id of verification.providers) {
      if (options.now >= verification.targets[id].since + 15 * MINUTE_MS) {
        options.verificationDue?.(id, candidate.account_id);
      }
    }
  }
  const waiting = verification ?? {
    reason,
    until: resets.length ? Math.min(...resets) : null,
  };
  if (JSON.stringify(metadata.waitingForCapacity) !== JSON.stringify(waiting)) {
    if (reason === 'invalid provider policy') {
      await deps.tx.append(
        'alert',
        { kind: 'job', id: candidate.id },
        { kind: 'provider.policy', level: 'error', text: reason }
      );
    }
    metadata.waitingForCapacity = waiting;
    await deps.store.run(
      "UPDATE jobs SET metadata = ? WHERE id = ? AND state = 'queued'",
      [toJson(metadata), candidate.id]
    );
  }
};
