import { checkWorker } from '#git/queue/repair-policy.mjs';
import { jobRoleQuery, roleProblem } from '#providers/roles.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { record } from '../audit.mjs';
import { toJob } from '../job-model.mjs';
import { PROVIDER_DOWN, unavailablePin } from './availability.mjs';
import { providerPinned, schedulingMetadata } from './metadata.mjs';
import { fallbackTarget, selectNodeTarget } from './model.mjs';
import { pinProblem } from './pin.mjs';
import {
  noRefusalTarget,
  refusedTarget,
  reviewCandidateSpecs,
  reviewExclusions,
} from './refusal-targets.mjs';
import { onlyOn, personsChoice, reviewMove } from './review-failover.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps } from '../types.d.ts' */
/** @import { FallbackPolicy } from './availability.mjs' */
/** @typedef {{excluded?: Awaited<ReturnType<typeof reviewExclusions>>, parkOnExhaustion?: boolean, move?: Awaited<ReturnType<typeof reviewMove>>}} Retry Restrictions of a refusal retry or a picked review */
/** @typedef {{metadata: Row, retryModel: boolean, excluded?: Awaited<ReturnType<typeof reviewExclusions>>, independent?: unknown}} Route Target restrictions */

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
 * @param {Route} route - Target restrictions
 * @returns {boolean} Whether routing may choose this target
 */
function canReplace(row, target, route) {
  const { metadata, retryModel, excluded, independent } = route;
  const { provider, model } = target;
  const allowed =
    provider === row.provider ? retryModel : !providerPinned(row, metadata);
  return (
    allowed &&
    !rejected(target, metadata) &&
    !refusedTarget(excluded, provider, model) &&
    !refusedTarget(independent, provider, model)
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
 * Refusal retries consider every configured reviewer. Ordinary jobs use the
 * configured failover order and try preferred models after a model rejection.
 * @param {QueueDeps} deps - Account picker
 * @param {Pick<Settings,'providers'|'swarm'>} config - Routing defaults
 * @param {Row} row - Queued job
 * @param {{excluded?: Awaited<ReturnType<typeof reviewExclusions>>, retryModel:boolean, fallbacks:string[], project:Parameters<typeof reviewCandidateSpecs>[2], held?:boolean}} policy - Routing restrictions
 * @returns {Promise<Iterable<string>>} Candidate specs in preference order
 */
async function replacementSpecs(
  deps,
  config,
  row,
  { excluded, retryModel, fallbacks, project, held }
) {
  if (excluded || held) {
    const accounts = await deps.accounts.list();
    return reviewCandidateSpecs(config, accounts, project);
  }
  if (!retryModel) {
    return fallbacks;
  }
  const { providers } = config;
  const current =
    providers[/** @type {keyof typeof providers} */ (row.provider)];
  return [
    ...current.preferredModels.map(model => `${row.provider}:${model}`),
    ...fallbacks,
  ];
}

/**
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {FallbackPolicy & {skip:string[]}} options - Policy and availability
 * @param {Retry} retry - Restrictions of the retry or the review
 * @returns {Promise<{providers:Settings['providers'],targets:ReturnType<typeof fallbackTarget>[],route:Route,only:string|undefined,waiting:boolean}>}
 * The candidates in order and what narrows them
 */
async function replacementPlan(deps, row, options, { excluded, move }) {
  const { nodeId, fallbacks } = options;
  const project = await deps.projects.get(row.project_id);
  const providers = await deps.settings.get('providers');
  const swarm = await deps.settings.get('swarm');
  const config = { providers, swarm };
  const metadata = schedulingMetadata(row);
  const retryModel =
    rejected(row, metadata) || refusedTarget(excluded, row.provider, row.model);
  const independent = move?.independent;
  const route = { metadata, retryModel, excluded, independent };
  const source = { excluded, retryModel, fallbacks, project };
  /** @param {boolean} [held] - Consider every reviewer
   * @returns {Promise<ReturnType<typeof fallbackTarget>[]>} Targets in order */
  const targetsOf = async held => {
    const narrowed = { ...source, held };
    const specs = await replacementSpecs(deps, config, row, narrowed);
    return [...specs].map(spec =>
      fallbackTarget(config, project.providerOverrides, spec, nodeId)
    );
  };
  const targets = await targetsOf(move?.held);
  // Every reviewer counts for that, not only the ones listed as fallbacks.
  let reviewers = targets;
  if (move?.set) {
    reviewers = await targetsOf(true);
  }
  const takes = reviewers.filter(target => canReplace(row, target, route));
  const only = onlyOn(row, move?.set, { retryModel, takes });
  // A held review waits for a node rather than for a repaired setting.
  const waiting = Boolean(only || move?.away || (move?.held && !excluded));
  return { providers, targets, route, only, waiting };
}

/**
 * Resolve a replacement before claiming, preserving node and role restrictions.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Queued job
 * @param {FallbackPolicy & {skip:string[]}} options - Policy and availability
 * @param {Retry} [retry] - Restrictions of a refusal retry or a picked review
 * @returns {Promise<{provider:string,model:string|null,effort:string|null,targets:string|null,skipped:string[]}|{park:string}|null>} First eligible target or permanent incompatibility
 */
const replacement = async (deps, row, options, retry = {}) => {
  const { nodeId } = options;
  const { excluded } = retry;
  const plan = await replacementPlan(deps, row, options, retry);
  const { providers, route, only } = plan;
  const availability = { ...options, now: deps.clock.now() };
  const fit = { ...options, providers, nodeId: excluded ? nodeId : undefined };
  const skipped = [];
  let { waiting } = plan;
  for (const target of plan.targets) {
    const leaves = only !== undefined && target.provider !== only;
    if (leaves || !canReplace(row, target, route)) {
      continue;
    }
    if (target.problem) {
      skipped.push(target.problem);
      continue;
    }
    const wait = fallbackWait(route.metadata, target, availability);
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
 * @param {FallbackPolicy & {skip:string[],now:number}} options - Routing constraints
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
    const down = await unavailablePin(deps, candidate, metadata, {
      reasons,
      localAccounts: excluded && options.localAccounts,
    });
    if (down) {
      return excluded ? { park: noRefusalTarget } : null;
    }
    if (!refused && !rejected(candidate, metadata)) {
      return reason ? null : false;
    }
  }
  if (!reason) {
    return false;
  }
  if (personsChoice(metadata, reason)) {
    return null;
  }
  const move = await reviewMove(deps, candidate, {
    runs: options.runs,
    reason,
    excluded: Boolean(excluded),
  });
  const target = await replacement(
    deps,
    candidate,
    { ...options, reasons },
    { excluded, move, parkOnExhaustion: refused || PROVIDER_DOWN.test(reason) }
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
export const recordFallback = async (deps, candidate, target) => {
  const metadata = schedulingMetadata(candidate);
  delete metadata.usageLimitUntil;
  metadata.fallback = {
    from: candidate.provider,
    model: candidate.model,
    to: target.provider,
    toModel: target.model,
    reason: `Ran on ${target.provider} because ${candidate.provider} ${target.reason}`,
  };
  await deps.store.run(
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
  await record(deps, {
    actor: 'vespiary',
    via: 'daemon',
    action: 'job.failover',
    target: candidate.id,
    data: metadata.fallback,
  });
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
  const move = await reviewMove(deps, row, {
    runs: undefined,
    reason: '',
    excluded: false,
  });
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
    { excluded, move, parkOnExhaustion: true }
  );
};
