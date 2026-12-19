import { roleProblem } from '#providers/roles.mjs';

import { toJson } from '../utils.mjs';
import { schedulingMetadata } from './metadata.mjs';
import { resolveTarget } from './model.mjs';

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
    const providers = await deps.settings.get('providers');
    if (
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
    await accountReasons(deps.accounts, reasons);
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
 * @param {QueueDeps['accounts']} service - Node account picker
 * @param {Map<string,string>} reasons - Excluded providers
 */
export const accountReasons = async (service, reasons) => {
  const accounts = await service.list();
  for (const provider of new Set(accounts.map(a => a.provider))) {
    if (
      !accounts.some(
        account => account.provider === provider && account.enabled
      )
    ) {
      reasons.set(provider, 'has no enabled accounts');
      continue;
    }
    const free = await service.candidates(provider);
    if (free.length) {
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
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[]}} options - Policy and availability
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null}|null>} First eligible target
 */
const replacement = async (
  deps,
  row,
  { nodeId, fallbacks, reasons, skip, reported }
) => {
  const project = await deps.projects.get(row.project_id);
  const providers = await deps.settings.get('providers');
  const metadata = schedulingMetadata(row);
  const { fallbackEfforts: levels = {} } = await deps.settings.get('swarm');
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
    const [provider, ...parts] = spec.split(':');
    if (
      (!retryModel && provider === row.provider) ||
      (row.account_id && provider !== row.provider) ||
      reasons.has(provider) ||
      skip.includes(provider)
    ) {
      continue;
    }
    const { model, effort, targets } = await resolveTarget(
      deps,
      project.providerOverrides,
      provider,
      {
        model: parts.join(':').trim() || undefined,
        effort: levels[spec],
        nodeAffinity: nodeId,
      }
    );
    if (exhausted(metadata, provider, model, deps.clock.now())) {
      continue;
    }
    const settings =
      providers[/** @type {keyof typeof providers} */ (provider)];
    const effective = reported
      ? { ...providers, [provider]: { ...settings, enabled: true } }
      : providers;
    if (
      !roleProblem(provider, {
        providers: effective,
        model,
        role: row.kind === 'review' ? 'review' : 'swarm',
        jobMode: row.mode,
      })
    ) {
      return { provider, model, effort, targets };
    }
  }
  return null;
};

/**
 * A null result keeps the job queued. A job that hit its own CLI limit
 * may leave early only on another provider.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[],now:number}} options - Routing constraints
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,reason:string}|false|null>} Replacement, false for original, null to wait
 */
export const routeJob = async (deps, candidate, options) => {
  const { now, reasons } = options;
  const metadata = schedulingMetadata(candidate);
  let reason = reasons.get(candidate.provider);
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
    const pinned = await deps.store.get(
      'SELECT cooldown_until FROM accounts WHERE id = ?',
      [candidate.account_id]
    );
    if (
      Number(pinned?.cooldown_until) > now ||
      reasons.has(candidate.provider)
    ) {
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
  return target ? { ...target, reason } : null;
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
