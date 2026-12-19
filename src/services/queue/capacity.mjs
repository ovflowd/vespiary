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
  const { now, reasons } = options;
  const { allowed, chain } = policyFor(options.swarm, row);
  const ids = new Set(
    [
      row.provider,
      ...(row.account_id ? [] : chain.map(s => s.split(/[:@]/)[0])),
    ].filter(allowed)
  );
  const previous = schedulingMetadata(row).waitingForCapacity;
  /** @type {Record<string,{since:number,until:number}>} */
  const targets = {};
  const providers = [];
  for (const id of ids) {
    const exclusion = id === row.provider ? reason : reasons.get(id);
    let unverified = exclusion === 'is unverified';
    if ([undefined, 'is signed out', 'is unavailable'].includes(exclusion)) {
      const eligible = await eligibleAccount(deps, row, id, options);
      unverified = !eligible;
    }
    if (unverified) {
      targets[id] = verificationDeadline(previous, id, now);
      providers.push(id);
    } else if (
      exclusion === 'is disabled' &&
      Number.isSafeInteger(previous?.targets?.[id]?.since)
    ) {
      // A disabled node has no evidence that another node's login recovered.
      targets[id] = previous.targets[id];
    }
  }
  const waiting = Object.keys(targets);
  if (!waiting.length) {
    return;
  }
  const since = Math.max(...waiting.map(id => targets[id].since));
  const until = Math.min(...waiting.map(id => targets[id].until));
  const text = `waiting for verification of ${waiting.join(', ')}`;
  if (now - since >= 2 * HOUR_MS && waiting.length === ids.size) {
    await parkUnverified(deps, row, now, text);
    return null;
  }
  return {
    reason: `${text} (probing at ${new Date(until).toISOString().slice(11, 16)})`,
    until,
    since,
    providers,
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
