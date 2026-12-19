import { roleProblem } from '#providers/roles.mjs';

import { PINNED_ONLY } from '../constants.mjs';
import { accountHeadroom } from '../usage-windows.mjs';
import { toJson } from '../utils.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { fallbackTarget, selectNodeTarget } from './model.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps,LeaseRequest } from '../types.d.ts' */

/**
 * Reuse the account picker’s eligibility checks without marking an account used.
 * @param {QueueDeps} deps - Queue services
 * @param {LeaseRequest} request - Node login status
 * @returns {Promise<{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>}|null>} Order and public explanations
 */
export const fallbackPolicy = async (deps, request) => {
  const { fallbacks } = await deps.settings.get('swarm');
  if (!fallbacks.length && !request.unavailable) {
    const configured = await deps.store.get(
      'SELECT 1 FROM accounts WHERE enabled = 1 LIMIT 1'
    );
    const providers = await deps.settings.get('providers');
    if (
      !configured &&
      !Object.values(providers).some(config => config.preferredModels.length)
    ) {
      return null;
    }
  }
  const reasons = new Map(
    (request.signedOut ?? []).map(id => [id, 'is signed out'])
  );
  if (request.unavailable) {
    for (const [id, reason] of Object.entries(request.unavailable)) {
      reasons.set(id, reason);
    }
  } else if (!request.noFileProjects) {
    const accounts = await deps.accounts.pool();
    accountReasons(accounts, reasons);
  }
  return {
    nodeId: request.nodeId,
    fallbacks,
    reasons,
    reported: Boolean(request.unavailable),
  };
};

/**
 * Check the executing node's accounts without reserving one.
 * @param {Awaited<ReturnType<QueueDeps['accounts']['pool']>>} accounts - Node account pool
 * @param {Map<string,string>} reasons - Excluded providers
 */
export const accountReasons = (accounts, reasons) => {
  for (const provider of new Set(accounts.map(a => a.provider))) {
    if (
      !accounts.some(
        account => account.provider === provider && account.enabled
      )
    ) {
      reasons.set(provider, 'has no enabled accounts');
      continue;
    }
    const free = accounts.filter(
      account => account.provider === provider && account.autoHeadroom > 0
    );
    if (free.some(account => account.weight > 0)) {
      continue;
    }
    if (free.length) {
      if (!reasons.has(provider)) {
        reasons.set(provider, PINNED_ONLY);
      }
      continue;
    }
    const weekly = accounts.some(
      a =>
        a.enabled &&
        a.provider === provider &&
        /weekly/i.test(a.lastError ?? '')
    );
    reasons.set(
      provider,
      weekly
        ? 'hit its weekly limit'
        : 'has no account outside cooldown or usage limits'
    );
  }
};

/**
 * A manual pin can still run when every automatic account is unavailable.
 * @param {string} provider - Provider name
 * @param {string|null} pinned - Pinned account id
 * @param {Map<string,string>} reasons - Report from the executing node
 */
const providerReason = (provider, pinned, reasons) => {
  const reason = reasons.get(provider);
  return pinned && reason === PINNED_ONLY ? undefined : reason;
};

/**
 * A model rejection lasts for this job. Quota failures expire at reset.
 * @param {Row} metadata - Scheduling history
 * @param {string} provider - Provider id
 * @param {string|null} model - Selected model
 * @param {number} now - Lease time
 */
const exhausted = (metadata, provider, model, now) => {
  const until = metadata.attemptedTargets?.[JSON.stringify([provider, model])];
  return (
    until === null ||
    until > now ||
    metadata.providerCooldowns?.[provider] > now
  );
};

/**
 * @param {Row} row - Current target
 * @param {Row} metadata - Scheduling history
 */
const rejected = (row, metadata) =>
  metadata.attemptedTargets?.[JSON.stringify([row.provider, row.model])] ===
  null;

/**
 * @param {import('#config/types.d.ts').Settings['providers']} providers - Provider settings
 * @param {Row} row - Job restrictions
 * @param {ReturnType<typeof fallbackTarget>} target - Effective choice
 * @param {boolean} [reported] - The node reported provider availability
 */
const roleAllows = (providers, row, { provider, model }, reported) => {
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
  const effective = reported
    ? { ...providers, [provider]: { ...settings, enabled: true } }
    : providers;
  return !roleProblem(provider, {
    providers: effective,
    model,
    role: row.kind === 'review' ? 'review' : 'swarm',
    jobMode: row.mode,
  });
};

/**
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[]}} options - Policy and availability
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,skipped:string[]}|{park:string}|null>} First eligible target or permanent incompatibility
 */
const replacement = async (
  deps,
  row,
  { nodeId, fallbacks, reasons, skip, reported }
) => {
  const project = await deps.projects.get(row.project_id);
  const providers = await deps.settings.get('providers');
  const metadata = schedulingMetadata(row);
  const swarm = await deps.settings.get('swarm');
  const skipped = [];
  let waiting = false;
  const retryModel = rejected(row, metadata);
  const current =
    providers[/** @type {keyof typeof providers} */ (row.provider)];
  const choices = retryModel
    ? [
        ...current.preferredModels.map(model => `${row.provider}:${model}`),
        ...fallbacks,
      ]
    : fallbacks;
  for (const spec of choices) {
    const target = fallbackTarget(
      { providers, swarm },
      project.providerOverrides,
      spec,
      nodeId
    );
    const { provider, model, problem } = target;
    if (
      (!retryModel && provider === row.provider) ||
      (row.account_id && provider !== row.provider)
    ) {
      continue;
    }
    if (problem) {
      skipped.push(problem);
      continue;
    }
    if (rejected(target, metadata)) {
      continue;
    }
    if (
      providerReason(provider, row.account_id, reasons) ||
      skip.includes(provider) ||
      exhausted(metadata, provider, model, deps.clock.now())
    ) {
      waiting = true;
      continue;
    }
    if (roleAllows(providers, row, target, reported)) {
      return { ...target, skipped };
    }
  }
  if (skipped.length && !waiting) {
    return {
      park: `Fix fallback model or effort and retry: ${skipped.join(', ')}`,
    };
  }
  return null;
};

/**
 * A pin bypasses weight, but cannot bypass a usage limit.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - Pinned account
 * @param {number} now - Lease time
 */
const pinLimited = async (deps, id, now) => {
  const pinned = await deps.store.get(
    'SELECT cooldown_until FROM accounts WHERE id = ?',
    [id]
  );
  const room = await accountHeadroom(deps, id, now);
  return !room || Number(pinned?.cooldown_until) > now;
};

/**
 * A null result keeps the job queued. A job that hit its own CLI limit
 * may leave early only on another provider.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[],now:number}} options - Routing constraints
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,reason:string}|{park:string}|false|null>} Replacement, false for original, null to wait
 */
const routeUnavailable = async (deps, candidate, options) => {
  const { now, reasons } = options;
  const metadata = schedulingMetadata(candidate);
  let reason = providerReason(
    candidate.provider,
    candidate.account_id,
    reasons
  );
  const blocked = Boolean(reason) || options.skip.includes(candidate.provider);
  if (rejected(candidate, metadata)) {
    reason = 'rejected the model';
  } else if (exhausted(metadata, candidate.provider, candidate.model, now)) {
    reason = 'hit its usage limit';
  }
  if (Number(candidate.available_at) > now) {
    if (metadata.usageLimitUntil !== Number(candidate.available_at)) {
      return null;
    }
    reason = /weekly/i.test(candidate.error ?? '')
      ? 'hit its weekly limit'
      : 'hit its usage limit';
  }
  if (candidate.account_id) {
    const held = await pinLimited(deps, candidate.account_id, now);
    if (held || blocked) {
      return null;
    }
    if (!rejected(candidate, metadata)) {
      return reason ? null : false;
    }
  }
  if (!reason) {
    return false;
  }
  const target = await replacement(deps, candidate, options);
  return explain(target, reason);
};

/**
 * @param {Awaited<ReturnType<typeof replacement>>} target - Candidate decision
 * @param {string} reason - Primary provider issue
 */
const explain = (target, reason) => {
  if (!target || 'park' in target) {
    return target;
  }
  const skipped = target.skipped.length
    ? `. Skipped: ${target.skipped.join(', ')}`
    : '';
  return { ...target, reason: reason + skipped };
};

/**
 * Isolate malformed job data before making any changes to the lease.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {string} nodeId - Leasing node
 * @param {Parameters<typeof routeUnavailable>[2]|null} routing - Optional fallback policy
 */
export const routeJob = async (deps, candidate, nodeId, routing) => {
  try {
    selectNodeTarget(candidate, nodeId);
    if (!routing) {
      return false;
    }
    const decision = await routeUnavailable(deps, candidate, routing);
    return decision;
  } catch (error) {
    return {
      park: `Check job target and retry: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

/**
 * Persist the decision inside the lease transaction so replays see it too.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Original job
 * @param {{provider:string,model:string|null,effort:string|null,targets:string|null,reason:string}} target - Replacement
 * @returns {Promise<void>}
 */
export const recordFallback = async ({ store }, candidate, target) => {
  const metadata = schedulingMetadata(candidate);
  delete metadata.usageLimitUntil;
  metadata.fallback = {
    from: candidate.provider,
    model: candidate.model,
    to: target.provider,
    toModel: target.model,
    reason: `Ran on ${target.provider} because ${candidate.provider} ${target.reason}`,
  };
  await store.run(
    'UPDATE jobs SET provider = ?, model = ?, effort = ?, node_targets = ?, available_at = NULL, metadata = ? WHERE id = ?',
    [
      target.provider,
      target.model,
      target.effort,
      target.targets,
      toJson(metadata),
      candidate.id,
    ]
  );
};

/**
 * Stop a rejected model at exhaustion even when retries remain.
 * @param {QueueDeps} deps - Queue services
 * @param {Row} row - Failed attempt
 */
export const rejectModel = async (deps, row) => {
  const metadata = schedulingMetadata(row);
  metadata.attemptedTargets = {
    ...metadata.attemptedTargets,
    [JSON.stringify([row.provider, row.model])]: null,
  };
  row.metadata = toJson(metadata);
  const { fallbacks } = await deps.settings.get('swarm');
  return replacement(deps, row, {
    fallbacks,
    nodeId: row.lease_node,
    reasons: new Map(),
    skip: [],
    reported: true,
  });
};
