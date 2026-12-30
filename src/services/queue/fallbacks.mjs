import { checkWorker } from '#git/queue/repair-policy.mjs';
import { jobRoleQuery, roleProblem } from '#providers/roles.mjs';
import { toJson } from '#store/columns.mjs';

import { inRotation } from '../account-selection.mjs';
import { toJob } from '../job-model.mjs';
import { platformSkips } from '../nodes.mjs';
import { automatic, automaticSpecs, independentTarget } from './automatic.mjs';
import { providerPinned, schedulingMetadata } from './metadata.mjs';
import { fallbackTarget, routing, selectNodeTarget } from './model.mjs';
import { targetHold } from './target-readiness.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps,LeaseRequest,NodeInfo,Project } from '../types.d.ts' */

/** Encodes a target exactly as stored in attemptedTargets.
 * @param {string} provider - Target provider
 * @param {string | null} model - Target model
 * @returns {string} A key unique to the provider and model.
 */
export const targetKey = (provider, model) => JSON.stringify([provider, model]);

/**
 * @param {LeaseRequest} request - Worker offer
 * @returns {Map<string,string>} Providers refusing new jobs on the node
 */
export const offeredReasons = request => {
  const reasons = new Map(
    (request.signedOut ?? []).map(id => [id, 'is signed out'])
  );
  for (const [id, reason] of Object.entries(request.unavailable ?? {})) {
    reasons.set(id, reason);
  }
  for (const [id, limit] of Object.entries(request.providerLimits ?? {})) {
    if (limit === 0 && !reasons.has(id)) {
      reasons.set(id, 'is unavailable');
    }
  }
  return reasons;
};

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
  const reasons = offeredReasons(request);
  if (!request.unavailable && !request.noFileProjects) {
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
    if (reasons.has(provider)) {
      continue;
    }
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

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Job
 * @param {Pick<Settings,'providers'|'swarm'>} config - Settings
 * @param {{fallbacks:string[],reported?:boolean,retryModel:boolean,project:Project,nodeId?:string,independent:boolean}} options - Routing constraints
 * @returns {Promise<string[]>} Targets to consider */
async function replacementOrder(
  deps,
  row,
  config,
  { fallbacks, reported, retryModel, project, nodeId, independent }
) {
  let order = fallbacks;
  if (reported && automatic(row, project, config.swarm, independent)) {
    order = await automaticSpecs(deps, config, nodeId);
  }
  if (!retryModel) {
    return order;
  }
  const current =
    config.providers[/** @type {keyof Settings['providers']} */ (row.provider)];
  return [
    ...current.preferredModels.map(model => `${row.provider}:${model}`),
    ...order,
  ];
}

/**
 * @param {Row} row - Current target
 * @param {Row} metadata - Scheduling history
 * @param {string} provider - Candidate provider
 * @returns {boolean} Whether the job may use a replacement from this provider
 */
const canReplace = (row, metadata, provider) =>
  provider === row.provider
    ? rejected(row, metadata)
    : !providerPinned(row, metadata);

/** @typedef {{reported?:boolean,nodeId?:string,fallbacks:string[],reasons:Map<string,string>,skip:string[],hold?:(target:Row)=>Promise<string|null>}} FallbackOptions */

/**
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {FallbackOptions} options - Policy and availability
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,skipped:string[]}|{park:string}|null>} First eligible target or permanent incompatibility
 */
const replacement = async (deps, row, options) => {
  const { nodeId, reasons, skip, reported, hold } = options;
  const project = await deps.projects.get(row.project_id);
  const config = await routing(deps.settings);
  const metadata = schedulingMetadata(row);
  const skipped = [];
  let waiting = false;
  const retryModel = rejected(row, metadata);
  const independent = await independentTarget(deps, row);
  const choices = await replacementOrder(deps, row, config, {
    ...options,
    retryModel,
    project,
    independent: Boolean(independent),
  });
  for (const spec of choices) {
    const target = fallbackTarget(
      config,
      project.providerOverrides,
      spec,
      nodeId
    );
    const { provider, model, problem } = target;
    if (!canReplace(row, metadata, provider)) {
      continue;
    }
    if (problem) {
      skipped.push(problem);
      continue;
    }
    if (independent?.(target) === false || rejected(target, metadata)) {
      continue;
    }
    const blocked = reasons.has(provider) || skip.includes(provider);
    const limited = exhausted(metadata, provider, model, deps.clock.now());
    if (blocked || limited) {
      waiting = true;
    } else if (roleAllows(config.providers, row, target, reported)) {
      const held = await hold?.({ ...row, provider });
      if (!held) {
        return { ...target, skipped };
      }
      waiting = true;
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
 * A limit on Automatic accounts says nothing about a pin, which is checked on
 * its own before the claim.
 * @param {Row} row - Queued job
 * @param {FallbackOptions} options - Node's availability and capacity
 * @returns {Map<string, string>} The exclusions that apply to this job.
 */
const reasonsFor = (row, { reasons, skip }) => {
  const relevant = row.account_id
    ? new Map([...reasons].filter(([, reason]) => PROVIDER_DOWN.test(reason)))
    : reasons;
  return skip.includes(row.provider)
    ? new Map([...relevant, [row.provider, 'is unavailable']])
    : relevant;
};

/** Whether retry backoff permits an early move to another provider.
 * @param {Row} row - Queued job
 * @param {number} now - Routing time
 * @returns {boolean} Whether this is a usage-limit requeue awaiting reset
 */
export const earlyFallback = (row, now) =>
  Number(row.available_at) > now &&
  schedulingMetadata(row).usageLimitUntil === Number(row.available_at);

/**
 * @param {Row} candidate - Queued job
 * @param {Row} metadata - Validated scheduling history
 * @param {Map<string,string>} reasons - Effective node exclusions
 * @param {number} now - Routing time
 * @returns {string|undefined|null} Provider refusal, or null during retry backoff
 */
function primaryReason(candidate, metadata, reasons, now) {
  if (Number(candidate.available_at) > now) {
    if (!earlyFallback(candidate, now)) {
      return null;
    }
    return /weekly/i.test(candidate.error ?? '')
      ? 'hit its weekly limit'
      : 'hit its usage limit';
  }
  if (rejected(candidate, metadata)) {
    return 'rejected the model';
  }
  if (exhausted(metadata, candidate.provider, candidate.model, now)) {
    return 'hit its usage limit';
  }
  return reasons.get(candidate.provider);
}

/**
 * A null result keeps the job queued. A job that hit its own CLI limit
 * may leave early only on another provider.
 * @param {QueueDeps} deps - Services
 * @param {Row} candidate - Queued job
 * @param {FallbackOptions & {now:number}} options - Routing constraints
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,reason:string}|{park:string}|false|null>} Replacement, false for original, null to wait
 */
const routeUnavailable = async (deps, candidate, options) => {
  const { now } = options;
  const reasons = reasonsFor(candidate, options);
  const metadata = schedulingMetadata(candidate);
  if (candidate.created_by === 'merge-queue' && metadata.hunkOnly) {
    return reasons.has(candidate.provider) ? null : false;
  }
  let reason = primaryReason(candidate, metadata, reasons, now);
  if (reason === null) {
    return null;
  }
  let primaryHold;
  if (!reason) {
    primaryHold = await options.hold?.(candidate);
    if (primaryHold) {
      reason = 'has no ready account';
    }
  }
  if (!reason) {
    return false;
  }
  if (
    candidate.account_id &&
    (reasons.has(candidate.provider) || !rejected(candidate, metadata))
  ) {
    return null;
  }
  const target = await replacement(deps, candidate, { ...options, reasons });
  return primaryHold && target && 'park' in target
    ? null
    : explain(target, reason);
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
 * @param {Parameters<typeof routeUnavailable>[2]|null} policy - Optional fallback policy
 * @returns {Promise<false | { provider: string, model: string | null, effort:
 * string | null, targets: string | null, reason: string } | { park: string } |
 * null>} False when the job cannot run, null to wait, else what to change.
 */
export const routeJob = async (deps, candidate, nodeId, policy) => {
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
    if (policy) {
      const decision = await routeUnavailable(deps, candidate, policy);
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
  return replacement(deps, row, {
    fallbacks,
    nodeId: row.lease_node,
    reasons: new Map(),
    skip: [],
    reported: true,
  });
};

/**
 * @param {QueueDeps} deps - Scheduling services
 * @param {Row} row - Waiting job
 * @param {{now:number}} policy - Snapshot time
 * @param {NodeInfo} [worker] - Candidate node, when registered
 * @returns {Promise<boolean>} Whether a configured fallback is available
 */
export async function localFallback(deps, row, policy, worker) {
  if (worker?.role === 'satellite' || row.account_id) {
    return false;
  }
  const nodeId = worker?.id ?? row.node_affinity ?? '';
  const options = await fallbackPolicy(deps, { nodeId });
  if (!options) {
    return false;
  }
  const decision = await routeJob(deps, { ...row }, nodeId, {
    ...options,
    now: policy.now,
    nodeId,
    skip: platformSkips(worker),
    /** @param {Row} target - Candidate target
     * @returns {Promise<string|null>} Why this account must wait */
    hold: target => targetHold(deps, {}, target),
  });
  return Boolean(decision && !('park' in decision));
}
