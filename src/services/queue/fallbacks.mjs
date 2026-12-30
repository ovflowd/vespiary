import { checkWorker } from '#git/queue/repair-policy.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { toJob } from '../job-model.mjs';
import { platformSkips } from '../nodes.mjs';
import { automatic, automaticSpecs, independentTarget } from './automatic.mjs';
import {
  fallbackPolicy,
  PROVIDER_DOWN,
  reasonsFor,
  unavailablePin,
} from './availability.mjs';
import { providerPinned, schedulingMetadata } from './metadata.mjs';
import { fallbackTarget, routing, selectNodeTarget } from './model.mjs';
import { pinProblem } from './pin.mjs';
import {
  noRefusalTarget,
  refusedTarget,
  reviewCandidateSpecs,
  reviewExclusions,
} from './refusal-targets.mjs';
import { lacksModel, roleAllows, targetHold } from './target-readiness.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { FallbackPolicy } from './availability.mjs' */
/** @import { QueueDeps,NodeInfo,Project } from '../types.d.ts' */

/** Encodes a target exactly as stored in attemptedTargets.
 * @param {string} provider - Target provider
 * @param {string | null} model - Target model
 * @returns {string} A key unique to the provider and model.
 */
export const targetKey = (provider, model) => JSON.stringify([provider, model]);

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

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Job
 * @param {Pick<Settings,'providers'|'swarm'>} config - Settings
 * @param {{fallbacks:string[],reported?:boolean,retryModel:boolean,project:Project,nodeId?:string,independent:boolean,excluded?:Awaited<ReturnType<typeof reviewExclusions>>}} options - Routing constraints
 * @returns {Promise<string[]>} Targets to consider */
async function replacementOrder(
  deps,
  row,
  config,
  { fallbacks, reported, retryModel, project, nodeId, independent, excluded }
) {
  if (excluded) {
    const accounts = await deps.accounts.list();
    return [...reviewCandidateSpecs(config, accounts)];
  }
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

/** @typedef {FallbackPolicy & {skip:string[],hold?:(target:Row)=>Promise<string|null>}} FallbackOptions */

/** @typedef {{excluded?:Awaited<ReturnType<typeof reviewExclusions>>,parkOnExhaustion?:boolean}} RefusalPolicy */

/**
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {FallbackOptions} options - Policy and availability
 * @param {RefusalPolicy} [retry] - Refusal exclusions and exhaustion behavior
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,skipped:string[]}|{park:string}|null>} First eligible target or permanent incompatibility
 */
const replacement = async (
  deps,
  row,
  options,
  { excluded, parkOnExhaustion } = {}
) => {
  const project = await deps.projects.get(row.project_id);
  const config = await routing(deps.settings);
  const metadata = schedulingMetadata(row);
  const skipped = [];
  let waiting = false;
  const retryModel =
    rejected(row, metadata) || refusedTarget(excluded, row.provider, row.model);
  const independent = await independentTarget(deps, row);
  const choices = await replacementOrder(deps, row, config, {
    ...options,
    retryModel,
    excluded,
    project,
    independent: Boolean(independent),
  });
  const policy = { metadata, retryModel, independent, excluded };
  for (const spec of choices) {
    const target = fallbackTarget(
      config,
      project.providerOverrides,
      spec,
      options.nodeId
    );
    if (!candidateAllowed(row, target, policy)) {
      continue;
    }
    if (target.problem) {
      skipped.push(target.problem);
      continue;
    }
    const available = await fallbackReady(deps, row, target, {
      ...options,
      config,
      metadata,
      excluded,
    });
    if (available) {
      return { ...target, skipped };
    }
    waiting ||= available === false;
  }
  if (excluded) {
    return parkOnExhaustion && !waiting ? { park: noRefusalTarget } : null;
  }
  if (skipped.length && !waiting) {
    return {
      park: `Fix fallback model or effort and retry: ${skipped.join(', ')}`,
    };
  }
  return null;
};

/** @param {Row} row - Current target
 * @param {ReturnType<typeof fallbackTarget>} target - Alternative
 * @param {{metadata:Row,retryModel:boolean,independent:Awaited<ReturnType<typeof independentTarget>>,excluded:RefusalPolicy['excluded']}} policy - Model restrictions
 * @returns {boolean} Whether the alternative may be used for this job
 */
function candidateAllowed(
  row,
  target,
  { metadata, retryModel, independent, excluded }
) {
  const { provider, model } = target;
  const allowed =
    provider === row.provider ? retryModel : !providerPinned(row, metadata);
  return (
    allowed &&
    !refusedTarget(excluded, provider, model) &&
    (Boolean(target.problem) ||
      (independent?.(target) !== false && !rejected(target, metadata)))
  );
}

/** @param {QueueDeps} deps - Queue services
 * @param {Row} row - Queued job
 * @param {ReturnType<typeof fallbackTarget>} target - Eligible alternative
 * @param {FallbackOptions & {config:Awaited<ReturnType<typeof routing>>,metadata:Row,excluded:RefusalPolicy['excluded']}} policy - Worker and account constraints
 * @returns {Promise<boolean|undefined>} True when ready, false when waiting, undefined when incompatible
 */
async function fallbackReady(deps, row, target, policy) {
  const { provider, model } = target;
  const { config, metadata, excluded, reasons, skip, reported, hold, nodeId } =
    policy;
  const reason = reasons.get(provider);
  if (excluded && reason && PROVIDER_DOWN.test(reason)) {
    return;
  }
  const blocked =
    reason ||
    skip.includes(provider) ||
    exhausted(metadata, provider, model, deps.clock.now());
  if (blocked && !excluded) {
    return false;
  }
  if (!roleAllows(config.providers, row, target, reported)) {
    return;
  }
  if (excluded && nodeId) {
    const problem = await pinProblem(
      deps,
      nodeId,
      provider,
      fromJson(row.labels, [])
    );
    if (problem) {
      return;
    }
  }
  if (blocked) {
    return false;
  }
  const held = await hold?.({ ...row, provider });
  return !held;
}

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
 * @param {{reasons:Map<string,string>,now:number}} options - Effective node exclusions and routing time
 * @param {boolean} refused - Whether the target is excluded by a refusal
 * @returns {string|undefined|null} Provider refusal, or null during retry backoff
 */
function primaryReason(candidate, metadata, { reasons, now }, refused) {
  if (Number(candidate.available_at) > now) {
    if (!earlyFallback(candidate, now)) {
      return null;
    }
    return /weekly/i.test(candidate.error ?? '')
      ? 'hit its weekly limit'
      : 'hit its usage limit';
  }
  if (refused || rejected(candidate, metadata)) {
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
  const reasons = reasonsFor(candidate, options);
  const metadata = schedulingMetadata(candidate);
  if (candidate.created_by === 'merge-queue' && metadata.hunkOnly) {
    return reasons.has(candidate.provider) ? null : false;
  }
  const excluded = await reviewExclusions(deps, candidate, metadata);
  const refused = refusedTarget(excluded, candidate.provider, candidate.model);
  const reason = primaryReason(
    candidate,
    metadata,
    { ...options, reasons },
    refused
  );
  if (reason === null) {
    return null;
  }
  if (candidate.account_id && excluded) {
    const down = await unavailablePin(deps, candidate, metadata, {
      reasons: reasonsFor(candidate, { reasons: options.reasons, skip: [] }),
      localAccounts: options.localAccounts,
    });
    if (down) {
      return { park: noRefusalTarget };
    }
  }
  return routeAlternative(
    deps,
    candidate,
    { ...options, reasons },
    {
      reason,
      excluded,
      refused,
      wasRejected: rejected(candidate, metadata),
      unavailable: options.reasons.get(candidate.provider),
    }
  );
};

/** @param {QueueDeps} deps - Queue services
 * @param {Row} candidate - Queued job
 * @param {FallbackOptions} options - Worker constraints
 * @param {{reason:string|undefined,excluded:RefusalPolicy['excluded'],refused:boolean,wasRejected:boolean,unavailable:string|undefined}} state - Why the target may need replacing
 * @returns {Promise<ReturnType<typeof explain>|false>} The route, or false to use the original target
 */
async function routeAlternative(deps, candidate, options, state) {
  const { reason, excluded, refused, wasRejected, unavailable } = state;
  let primaryHold;
  if (!reason) {
    primaryHold = await options.hold?.(candidate);
  }
  if (!reason && !primaryHold) {
    return false;
  }
  if (
    candidate.account_id &&
    (options.reasons.has(candidate.provider) || (!refused && !wasRejected))
  ) {
    return null;
  }
  const target = await replacement(deps, candidate, options, {
    excluded,
    parkOnExhaustion:
      refused || Boolean(unavailable && PROVIDER_DOWN.test(unavailable)),
  });
  return primaryHold && target && 'park' in target
    ? null
    : explain(target, reason ?? 'has no ready account');
}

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
    if (policy || schedulingMetadata(candidate).refusalRetryOf) {
      const decision = await routeUnavailable(
        deps,
        candidate,
        policy ?? {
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
