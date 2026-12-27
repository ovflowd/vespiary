import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { digest } from './policy.mjs';

/** @import {Entry,Repair} from './types.d.ts' */
/** @import {Settings} from '#config/types.d.ts' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @typedef {Settings['mergeQueue']} Policy */

/** Bind queued disclosures and repair verification to the effective policy.
 * @param {Policy} policy - Queue configuration
 * @param {Settings} settings - Instance defaults
 * @returns {string}
 * A stable digest of settings that can change the repair decision.
 */
export function fingerprint(policy, settings) {
  const {
    conflicts,
    repairModels,
    maxRepairAttempts,
    requireLightweightReview,
    regenerate,
    mergeMethod,
    enabled,
    checks,
  } = policy;
  return digest(
    JSON.stringify([
      enabled,
      conflicts,
      repairModels,
      maxRepairAttempts,
      requireLightweightReview,
      regenerate,
      mergeMethod,
      checks,
      settings.swarm.mergeQueue,
    ])
  );
}

/** @param {ModuleContext} ctx - Leader
 * @param {Policy} policy - Effective settings
 * @param {Job} source - Original worker
 * @returns {Promise<{ models: string[]; policy: string; }>}
 * Repair models in preference order, plus the policy fingerprint.
 */
export async function targets(ctx, policy, source) {
  const settings = await ctx.services.settings.getAll();
  const { providers, swarm } = settings;
  const configured = policy.repairModels.length
    ? policy.repairModels
    : swarm.mergeQueue?.repair.models;
  const order = [...(configured ?? [])];
  if (!order.length) {
    const model = providers.ollama.model;
    if (
      providers.ollama.enabled &&
      model &&
      !roleProblem('ollama', { role: 'swarm', jobMode: 'ro', model, providers })
    ) {
      order.push(`ollama:${model}`);
    }
    const accounts = await ctx.services.accounts.list();
    for (const id of /** @type {const} */ (['codex', 'claude'])) {
      if (
        !providers[id].enabled ||
        !accounts.some(
          a =>
            a.provider === id &&
            a.enabled &&
            a.weight > 0 &&
            !a.lastError &&
            (a.cooldownUntil ?? 0) <= ctx.clock.now()
        )
      ) {
        continue;
      }
      const cheap = providers[id].preferredModels.find(name =>
        /mini|nano|haiku/i.test(name)
      );
      order.push(
        `${id}:${
          cheap ?? (id === 'codex' ? 'gpt-5.4-mini' : 'claude-haiku-4-5')
        }`
      );
    }
    order.push(source.provider + (source.model ? `:${source.model}` : ''));
  }
  return { models: [...new Set(order)], policy: fingerprint(policy, settings) };
}

/**
 * @param {Job} job - Queue worker
 * @returns {boolean}
 * True for a queue worker restricted to replacing conflict hunks.
 */
export const hunkJob = job =>
  job.createdBy === 'merge-queue' && job.metadata?.hunkOnly === true;

/**
 * @param {Job} job - Queue worker
 * @returns {boolean} Whether the worker matches the requested provider and model */
function matchesTarget(job) {
  return matches(job.metadata.target, effectiveTarget(job));
}

/** @param {Job} job - Worker after node selection
 * @returns {string} Model requested on the executing node */
function effectiveTarget(job) {
  return job.provider + (job.model ? `:${job.model}` : '');
}

/** @param {string} requested - Configured target
 * @param {string} actual - Effective worker
 * @returns {boolean} Whether a provider default or an exact model matches */
function matches(requested, actual) {
  return requested === actual || requested === actual.split(':')[0];
}

/** @param {Job} job - Queued worker
 * @param {Project} project - Latest project
 * @param {Settings} settings - Current defaults */
export function checkWorker(job, project, settings) {
  const policy = landPolicy.parse({
    ...settings.mergeQueue,
    .../** @type {object} */ (project.providerOverrides.land),
    .../** @type {object} */ (project.providerOverrides.mergeQueue),
  });
  if (
    !policy.enabled ||
    !policy.conflicts ||
    job.metadata.repairPolicy !== fingerprint(policy, settings) ||
    !matchesTarget(job)
  ) {
    throw conflict('Repair policy or model changed');
  }
}

/**
 * Accounts and nodes can resolve an alias differently. Compare the whole
 * family for floating Claude names and treat defaults as wildcards. Routed
 * names can also reach the same model through another provider.
 * @param {string} target - Configured provider and optional model
 * @returns {{provider:string, name:string, family?:string, unknown?:boolean}}
 * The most specific identity the target guarantees
 */
function identity(target) {
  const [provider, ...parts] = target.toLowerCase().split(':');
  const name = (parts.join(':').split('/').at(-1) ?? '')
    .replace(/(?:\[1m\]|:latest)$/, '')
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, '');
  const claude =
    /^(?:claude-)?(sonnet|opus|haiku|fable)(?:-(\d+(?:[.-]\d+)?))?$/.exec(name);
  if (claude) {
    const [, family, version] = claude;
    return {
      provider: 'claude',
      family,
      name: version ? `${family}-${version.replace('.', '-')}` : family,
    };
  }
  if (/^gpt-\d/.test(name)) {
    return { provider: 'codex', name };
  }
  if (['copilot', 'opencode', 'perplexity'].includes(provider)) {
    return { provider: '*', name, unknown: true };
  }
  return {
    provider,
    name,
    unknown: !name || provider === 'claude' || provider === 'codex',
  };
}

/** @param {string} first - Worker target
 * @param {string} second - Worker target
 * @returns {boolean} Whether the choices are provably separate */
function independent(first, second) {
  const left = identity(first);
  const right = identity(second);
  if (
    left.provider === '*' ||
    right.provider === '*' ||
    (left.name && left.name === right.name)
  ) {
    return false;
  }
  if (left.unknown || right.unknown) {
    return left.provider !== right.provider;
  }
  return (
    !left.family ||
    left.family !== right.family ||
    (left.name !== left.family && right.name !== right.family)
  );
}

/** Saved rebase answers can include earlier proposals. An invalid reply
 * supplies no answers, while an unavailable worker cannot take the review.
 * @param {Repair} repair - Current replay
 * @param {string} [effective] - Actual review worker when checking evidence
 * @returns {string|undefined} First eligible target in the configured order */
export function reviewTarget(
  { models, attempts, prefix, reviewer },
  effective
) {
  const writers = prefix?.length
    ? attempts.filter(a => a.status !== 'invalid' && a.status !== 'unavailable')
    : attempts.slice(-1);
  return models.find(target => {
    if (effective && (target !== reviewer || !matches(target, effective))) {
      return false;
    }
    return (
      !attempts.some(a => a.status === 'unavailable' && a.target === target) &&
      writers.every(
        writer =>
          independent(target, writer.target) &&
          independent(effective ?? target, writer.effective ?? writer.target)
      )
    );
  });
}

/** @param {Repair} r - Current replay
 * @returns {string} Eligible reviewer or an actionable failure */
export function requireReviewer(r) {
  const target = reviewTarget(r);
  if (!target) {
    throw conflict(
      'No eligible review model. Add another repair model and retry integration'
    );
  }
  return target;
}

/** @param {Repair} repair - Current replay
 * @param {string} [candidate] - Commit to land
 * @returns {boolean} Whether the exact result has the required review evidence */
export function vetted(repair, candidate) {
  if (
    !repair.attempts?.length &&
    repair.report.equivalent === true &&
    !repair.report.files.length
  ) {
    return true;
  }
  return Boolean(
    candidate &&
    repair.approved === candidate &&
    repair.review &&
    repair.reviewer &&
    repair.reviewIdentity &&
    repair.reviewer === reviewTarget(repair, repair.reviewIdentity)
  );
}

/** Check the target again when accepting a result, including after an upgrade.
 * @param {Entry} e - Active entry
 * @param {Job} job - Completed worker
 * @returns {{repair:Repair,target:string}} The matching attempt or review */
export function repairWorker(e, job) {
  const r = e.repair;
  if (
    !r ||
    r.active !== job.id ||
    job.parentId !== e.id ||
    job.mode !== 'ro' ||
    job.metadata.repairPolicy !== r.policy ||
    !hunkJob(job)
  ) {
    throw conflict('Invalid repair worker');
  }
  const effective = effectiveTarget(job);
  const target =
    r.review === job.id
      ? checkedReviewer(r, job, effective)
      : r.attempts.at(-1)?.target;
  if (!target || target !== job.metadata.target || !matchesTarget(job)) {
    throw conflict('Repair worker changed. Retry integration');
  }
  return { repair: r, target: effective };
}

/** @param {Repair} r - Current repair
 * @param {Job} job - Finished review
 * @param {string} effective - Actual worker target
 * @returns {string|undefined} Pinned model if still eligible */
function checkedReviewer(r, job, effective) {
  if (job.state === 'cancelled') {
    throw conflict(
      'Lightweight review cancelled or timed out. Check model availability and retry integration'
    );
  }
  return reviewTarget(r, effective);
}
