import { checkWorker } from '#git/queue/repair-policy.mjs';
import { jobRoleQuery, roleProblem } from '#providers/roles.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { inRotation } from '../account-selection.mjs';
import { toJob } from '../job-model.mjs';
import { providerPinned, schedulingMetadata } from './metadata.mjs';
import { fallbackTarget, selectNodeTarget } from './model.mjs';
import { pinProblem } from './pin.mjs';
import {
  noRefusalTarget,
  refusedTarget,
  reviewExclusions,
} from './refusal-targets.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps,LeaseRequest } from '../types.d.ts' */

/** Encodes a target exactly as stored in attemptedTargets.
 * @param {string} provider - Target provider
 * @param {string | null} model - Target model
 * @returns {string} A key unique to the provider and model.
 */
export const targetKey = (provider, model) => JSON.stringify([provider, model]);

/**
 * Reuse the account picker’s eligibility checks without marking an account used.
 * @param {QueueDeps} deps - Queue services
 * @param {LeaseRequest} request - Node login status
 * @returns {Promise<{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>}|null>} Order and public explanations
 */
export const fallbackPolicy = async (deps, request) => {
  const { fallbacks } = await deps.settings.get('swarm');
  if (!fallbacks.length && !request.unavailable && !request.signedOut?.length) {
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

/** What stops a provider's pinned jobs too. */
const PROVIDER_DOWN = /^is (?:disabled|unavailable|signed out)$/;

/**
 * Check the executing node's accounts without reserving one.
 * @param {QueueDeps['accounts']} service - Node account picker
 * @param {Map<string,string>} reasons - Excluded providers
 */
export const accountReasons = async (service, reasons) => {
  const accounts = await service.list();
  for (const provider of new Set(accounts.map(a => a.provider))) {
    const { reason, until } = await service.resolve(provider);
    if (!reason) {
      continue;
    }
    if (until === undefined) {
      // An account kept for pinned runs can still work, so this must not read
      // as a signed-out CLI. Primaries refuse a reason they do not know.
      const kept = accounts.some(
        a => a.provider === provider && a.enabled && !inRotation(a)
      );
      reasons.set(provider, kept ? 'has no enabled accounts' : 'is signed out');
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
 * @returns {boolean} Whether the target cannot be used now.
 */
const exhausted = (metadata, provider, model, now) => {
  const until = metadata.attemptedTargets?.[targetKey(provider, model)];
  return (
    until === null ||
    until > now ||
    metadata.providerCooldowns?.[provider] > now
  );
};

/**
 * @param {Row} row - Current target
 * @param {Row} metadata - Scheduling history
 * @returns {boolean} Whether this job already had the model refused.
 */
const rejected = (row, metadata) =>
  metadata.attemptedTargets?.[targetKey(row.provider, row.model)] === null;

/**
 * @param {Settings['providers']} providers - Provider settings
 * @param {Row} row - Job restrictions
 * @param {{provider:string,model:string|null}} target - Effective choice
 * @param {boolean} [reported] - The node reported provider availability
 * @returns {boolean} Whether the provider's roles permit the target.
 */
const roleAllows = (providers, row, { provider, model }, reported) => {
  const settings = providers[/** @type {keyof typeof providers} */ (provider)];
  const effective = reported
    ? { ...providers, [provider]: { ...settings, enabled: true } }
    : providers;
  return !roleProblem(provider, {
    providers: effective,
    model,
    ...jobRoleQuery(row.kind, row.mode),
  });
};

/** @param {Row} row - Queued job
 * @param {ReturnType<typeof fallbackTarget>} target - Candidate
 * @param {{metadata: Row, retryModel: boolean, excluded?: Awaited<ReturnType<typeof reviewExclusions>>}} policy - Target restrictions
 * @returns {boolean} Whether routing may choose this target
 */
function canReplace(row, target, { metadata, retryModel, excluded }) {
  const { provider, model } = target;
  const allowed =
    provider === row.provider ? retryModel : !providerPinned(row, metadata);
  return (
    allowed &&
    !rejected(target, metadata) &&
    !refusedTarget(excluded, provider, model)
  );
}

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Job restrictions
 * @param {ReturnType<typeof fallbackTarget>} target - Candidate
 * @param {{nodeId?:string, providers:Settings['providers'], reported?:boolean}} policy - Executing node and role settings
 * @returns {Promise<boolean>} Whether this node can run the target
 */
async function fallbackFits(
  deps,
  row,
  target,
  { nodeId, providers, reported }
) {
  if (nodeId) {
    const problem = await pinProblem(
      deps,
      nodeId,
      target.provider,
      fromJson(row.labels, [])
    );
    if (problem) {
      return false;
    }
  }
  return roleAllows(providers, row, target, reported);
}

/** @param {Row} metadata - Scheduling history
 * @param {ReturnType<typeof fallbackTarget>} target - Candidate
 * @param {{reasons:Map<string,string>,skip:string[],now:number}} policy - Availability and time
 * @returns {'temporary'|'unavailable'|undefined} Whether the target must wait
 */
function fallbackWait(metadata, { provider, model }, { reasons, skip, now }) {
  const reason = reasons.get(provider);
  if (reason && PROVIDER_DOWN.test(reason)) {
    return 'unavailable';
  }
  if (
    reason ||
    skip.includes(provider) ||
    exhausted(metadata, provider, model, now)
  ) {
    return 'temporary';
  }
}

/**
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[]}} options - Policy and availability
 * @param {{excluded?: Awaited<ReturnType<typeof reviewExclusions>>, parkOnExhaustion?: boolean}} [retry] - Refusal retry restrictions
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,skipped:string[]}|{park:string}|null>} First eligible target or permanent incompatibility
 */
const replacement = async (deps, row, options, retry = {}) => {
  const { nodeId, fallbacks } = options;
  const { excluded } = retry;
  const project = await deps.projects.get(row.project_id);
  const providers = await deps.settings.get('providers');
  const swarm = await deps.settings.get('swarm');
  const metadata = schedulingMetadata(row);
  const skipped = [];
  let waiting = false;
  const retryModel =
    rejected(row, metadata) || refusedTarget(excluded, row.provider, row.model);
  const current =
    providers[/** @type {keyof typeof providers} */ (row.provider)];
  const choices = retryModel
    ? [
        ...current.preferredModels.map(model => `${row.provider}:${model}`),
        ...fallbacks,
      ]
    : fallbacks;
  const route = { metadata, retryModel, excluded };
  const availability = { ...options, now: deps.clock.now() };
  const fit = { ...options, providers, nodeId: excluded ? nodeId : undefined };
  for (const spec of choices) {
    const target = fallbackTarget(
      { providers, swarm },
      project.providerOverrides,
      spec,
      nodeId
    );
    if (!canReplace(row, target, route)) {
      continue;
    }
    if (target.problem) {
      skipped.push(target.problem);
      continue;
    }
    const wait = fallbackWait(metadata, target, availability);
    if (wait && !excluded) {
      waiting = true;
      continue;
    }
    const compatible = await fallbackFits(deps, row, target, fit);
    if (compatible && !wait) {
      return { ...target, skipped };
    }
    waiting ||= compatible && wait === 'temporary';
  }
  return exhaustedFallback(skipped, waiting, retry);
};

/** @param {string[]} skipped - Invalid targets
 * @param {boolean} waiting - Some targets are temporarily unavailable
 * @param {NonNullable<Parameters<typeof replacement>[3]>} retry - Refusal retry restrictions
 * @returns {{park:string}|null} Owner or settings intervention, if needed
 */
function exhaustedFallback(skipped, waiting, { excluded, parkOnExhaustion }) {
  if (waiting) {
    return null;
  }
  if (excluded) {
    return parkOnExhaustion ? { park: noRefusalTarget } : null;
  }
  return skipped.length
    ? { park: `Fix fallback model or effort and retry: ${skipped.join(', ')}` }
    : null;
}

/**
 * A limit on Automatic accounts says nothing about a pin, which is checked on
 * its own before the claim.
 * @param {Row} row - Queued job
 * @param {Map<string,string>} reasons - Excluded providers
 * @returns {Map<string, string>} The exclusions that apply to this job.
 */
const reasonsFor = (row, reasons) =>
  row.account_id
    ? new Map([...reasons].filter(([, reason]) => PROVIDER_DOWN.test(reason)))
    : reasons;

/** @param {Row} row - Queued job
 * @param {Row} metadata - Scheduling history
 * @param {{reasons:Map<string,string>,now:number}} policy - Availability and time
 * @param {boolean} refused - Primary target is excluded
 * @returns {string|undefined|null} Routing reason, undefined to run, null for backoff
 */
function routeReason(row, metadata, { reasons, now }, refused) {
  if (Number(row.available_at) > now) {
    if (metadata.usageLimitUntil !== Number(row.available_at)) {
      return null;
    }
    return /weekly/i.test(row.error ?? '')
      ? 'hit its weekly limit'
      : 'hit its usage limit';
  }
  if (refused || rejected(row, metadata)) {
    return 'rejected the model';
  }
  if (exhausted(metadata, row.provider, row.model, now)) {
    return 'hit its usage limit';
  }
  return reasons.get(row.provider);
}

/**
 * A null result keeps the job queued. A job that hit its own CLI limit
 * may leave early only on another provider.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[],now:number}} options - Routing constraints
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,reason:string}|{park:string}|false|null>} Replacement, false for original, null to wait
 */
const routeUnavailable = async (deps, candidate, options) => {
  const { now } = options;
  const reasons = reasonsFor(candidate, options.reasons);
  const metadata = schedulingMetadata(candidate);
  if (candidate.created_by === 'merge-queue' && metadata.hunkOnly) {
    return reasons.has(candidate.provider) ? null : false;
  }
  const excluded = await reviewExclusions(deps, candidate, metadata);
  const refused = refusedTarget(excluded, candidate.provider, candidate.model);
  const reason = routeReason(candidate, metadata, { reasons, now }, refused);
  if (reason === null) {
    return null;
  }
  if (candidate.account_id) {
    if (reasons.has(candidate.provider)) {
      return null;
    }
    if (!refused && !rejected(candidate, metadata)) {
      return reason ? null : false;
    }
  }
  if (!reason) {
    return false;
  }
  const target = await replacement(
    deps,
    candidate,
    { ...options, reasons },
    {
      excluded,
      parkOnExhaustion: refused || PROVIDER_DOWN.test(reason),
    }
  );
  return explain(target, reason);
};

/**
 * @param {Awaited<ReturnType<typeof replacement>>} target - Candidate decision
 * @param {string} reason - Primary provider issue
 * @returns {{ park: string } | { reason: string, provider: string, model:
 * string | null, effort: string | null, targets: string | null, skipped:
 * string[] } | null} The decision with the reason and skipped targets added.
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
 * A job can rely on other nodes for a model that this one never sets.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job with the target of this node
 * @returns {Promise<boolean>} Whether only other nodes can supply the model.
 */
export const lacksModel = async (deps, row) => {
  const { provider, model } = row;
  if (model || !row.node_targets) {
    return false;
  }
  const providers = await deps.settings.get('providers');
  return !roleAllows(providers, row, { provider, model }, true);
};

/**
 * Isolate malformed job data before making any changes to the lease.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {string} nodeId - Leasing node
 * @param {Parameters<typeof routeUnavailable>[2]|null} routing - Optional fallback policy
 * @returns {Promise<false | { provider: string, model: string | null, effort:
 * string | null, targets: string | null, reason: string } | { park: string } |
 * null>} False when the job cannot run, null to wait, else what to change.
 */
export const routeJob = async (deps, candidate, nodeId, routing) => {
  try {
    selectNodeTarget(candidate, nodeId);
    if (
      candidate.created_by === 'merge-queue' &&
      schedulingMetadata(candidate).hunkOnly
    ) {
      const project = await deps.projects.get(candidate.project_id, {
        idOnly: true,
      });
      const settings = await deps.settings.getAll();
      checkWorker(toJob(candidate), project, settings);
    }
    if (routing || schedulingMetadata(candidate).refusalRetryOf) {
      const decision = await routeUnavailable(
        deps,
        candidate,
        routing ?? {
          nodeId,
          fallbacks: [],
          reasons: new Map(),
          skip: [],
          now: deps.clock.now(),
        }
      );
      if (decision !== false) {
        return decision;
      }
    }
    const waits = await lacksModel(deps, candidate);
    return waits ? null : false;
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
 * @returns {Promise<Awaited<ReturnType<typeof replacement>>>} Another target, a
 * reason to park, or null.
 */
export const rejectModel = async (deps, row) => {
  const metadata = schedulingMetadata(row);
  metadata.attemptedTargets = {
    ...metadata.attemptedTargets,
    [targetKey(row.provider, row.model)]: null,
  };
  row.metadata = toJson(metadata);
  const { fallbacks } = await deps.settings.get('swarm');
  const excluded = await reviewExclusions(deps, row, metadata);
  return replacement(
    deps,
    row,
    {
      fallbacks,
      nodeId: row.lease_node,
      reasons: new Map(),
      skip: [],
      reported: true,
    },
    { excluded, parkOnExhaustion: true }
  );
};
