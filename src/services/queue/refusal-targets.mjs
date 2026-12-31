import { toJob } from '../job-model.mjs';

/** @import {Account, Job, Project, QueueDeps} from '../types.d.ts' */
/** @import {Settings} from '#config/types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

export const reviewRefusalTargets = Symbol('reviewRefusalTargets');

/**
 * @param {Settings['swarm']} swarm - Instance settings
 * @param {Project} project - Reviewed project
 * @returns {{provider:string,model:string|undefined}|undefined} The review
 * provider a person set, the project's own before the instance's
 */
export function setReviewer(swarm, project) {
  const own = /** @type {{reviewer?:{provider?:string,model?:string}}} */ (
    project.providerOverrides.review ?? {}
  ).reviewer;
  const provider = own?.provider ?? swarm.review.provider;
  return provider ? { provider, model: own?.model } : undefined;
}

/**
 * Keep dispatch and lease-time replacement in the same preference order. A set
 * review provider comes before every other one.
 * @param {Pick<Settings,'providers'|'swarm'>} config - Routing defaults
 * @param {Account[]} accounts - Configured provider accounts
 * @param {Project} project - Reviewed project
 * @returns {Set<string>} Reviewer candidate specs, in order
 */
export function reviewCandidateSpecs({ swarm, providers }, accounts, project) {
  const configured = [
    ...swarm.fallbacks,
    ...accounts
      .filter(account => account.enabled)
      .map(account => account.provider),
    swarm.provider,
    ...Object.entries(providers).flatMap(([name, p]) =>
      p.preferredModels.map(model => `${name}:${model}`)
    ),
  ];
  const set = setReviewer(swarm, project);
  if (!set) {
    return new Set(configured);
  }
  const models = [set.model, set.provider === swarm.provider && swarm.model];
  const own = [
    set.provider,
    ...models.filter(Boolean).map(model => `${set.provider}:${model}`),
  ];
  /** @param {string} spec - Candidate
   * @returns {number} Whether it leaves the set provider */
  const leaves = spec => Number(spec.split(':', 1)[0] !== set.provider);
  return new Set(
    [...own, ...configured].toSorted((a, b) => leaves(a) - leaves(b))
  );
}

/**
 * Record both the requested target and the model the provider reported. A job
 * routed at lease time also carries the target it was originally queued with.
 * @param {Job} job - Refused review
 * @param {{provider?:string,model?:string|null}} [prior] - Reviewer whose evidence needs an independent ruling
 * @returns {{provider:string|null,model:string|null}[]} Targets to exclude
 */
export function refusedTargets(job, prior) {
  const { fallback, model } = job.metadata;
  const reported = typeof model === 'string' ? model : null;
  return [
    { provider: job.provider, model: job.model ?? reported },
    ...(reported ? [{ provider: null, model: reported }] : []),
    ...(prior?.provider
      ? [{ provider: prior.provider, model: prior.model ?? null }]
      : []),
    ...(typeof fallback?.from === 'string'
      ? [{ provider: fallback.from, model: fallback.model ?? null }]
      : []),
  ];
}

/**
 * A provider default can resolve to the refused model. With an unknown model
 * on either side, changing accounts alone is insufficient.
 * @param {unknown} targets - Persisted exclusions
 * @param {string} provider - Candidate provider
 * @param {string|null} model - Candidate model
 * @returns {boolean} Whether the target is excluded
 */
export function refusedTarget(targets, provider, model) {
  return (
    Array.isArray(targets) &&
    targets.some(
      target =>
        (target?.provider === provider &&
          (!target.model || !model || target.model === model)) ||
        (target?.provider === null && model !== null && target.model === model)
    )
  );
}

export const noRefusalTarget =
  'No independent model is available after the provider declined the review.';

/**
 * Older queued retries persisted only their predecessor's ID.
 * @param {QueueDeps} deps - Queue store
 * @param {Row} row - Queued job
 * @param {Row} metadata - Scheduling history
 * @returns {Promise<ReturnType<typeof refusedTargets>|undefined>} Exclusions
 */
export async function reviewExclusions(deps, row, metadata) {
  if (
    !['review-autopilot', 'review-triage'].includes(row.created_by) ||
    typeof metadata.refusalRetryOf !== 'string'
  ) {
    return;
  }
  if (Array.isArray(metadata.refusalTargets)) {
    return metadata.refusalTargets;
  }
  const previous = await deps.store.get('SELECT * FROM jobs WHERE id = ?', [
    metadata.refusalRetryOf,
  ]);
  return previous
    ? refusedTargets(toJob(previous))
    : [{ provider: row.provider, model: null }];
}
