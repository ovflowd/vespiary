import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';
import lists from '#providers/model-lists.json' with { type: 'json' };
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

/** Local tags and arbitrary routes have no verified runtime digest. Only
 * compare releases whose provider and canonical name we recognize.
 * @param {string} target - Provider and optional model
 * @returns {string|undefined} Release, family alias or provider default */
function identity(target) {
  const [provider, ...parts] = target.split(':');
  const name = parts
    .join(':')
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, '');
  if (provider === 'claude') {
    const id = name.replace(/^claude-/, '').replace('.', '-');
    if (
      !parts.length ||
      ['sonnet', 'opus', 'haiku', 'fable'].includes(id) ||
      lists.claude.includes(`claude-${id}`)
    ) {
      return `claude:${id}`;
    }
  }
  if (provider === 'codex' && (!parts.length || lists.openai.includes(name))) {
    return `codex:${name}`;
  }
  if (provider === 'grok' && (!parts.length || lists.grok.includes(name))) {
    return `grok:${name}`;
  }
}

/** @param {string} selected - Node selection
 * @param {string} [reported] - Model from usage
 * @returns {string|undefined} A release consistent with the selection */
function execution(selected, reported) {
  const choice = identity(selected);
  const actual = reported && identity(`${selected.split(':')[0]}:${reported}`);
  if (!choice || !actual || !/\d/.test(actual)) {
    return;
  }
  return covers(choice, actual) ? actual : undefined;
}

/** @param {string} choice - Canonical selection
 * @param {string} other - Canonical selection or release
 * @returns {boolean} Whether a default, family or exact name includes it */
function covers(choice, other) {
  return (
    choice === other ||
    (choice.endsWith(':') && other.startsWith(choice)) ||
    (/^claude:[a-z]+$/.test(choice) && other.startsWith(`${choice}-`))
  );
}

/** Saved rebase answers can include earlier proposals. An invalid reply
 * supplies no answers, while an unavailable worker cannot take the review.
 * @param {Repair} repair - Current replay
 * @param {string} [effective] - Selected reviewer when checking approval
 * @param {string} [reported] - Reviewer's model from usage
 * @returns {string|undefined} First eligible target in the configured order */
export function reviewTarget(
  { models, attempts, prefix, reviewer },
  effective,
  reported
) {
  const writers = prefix?.length
    ? attempts.filter(a => a.status !== 'invalid' && a.status !== 'unavailable')
    : attempts.slice(-1);
  const actual = effective && execution(effective, reported);
  return models.find(target => {
    const choice = identity(target);
    if (
      !choice ||
      (effective &&
        (target !== reviewer || !matches(target, effective) || !actual))
    ) {
      return false;
    }
    return (
      !attempts.some(a => a.status === 'unavailable' && a.target === target) &&
      writers.every(writer => {
        const requested = identity(writer.target);
        const selected = writer.effective;
        if (
          !requested ||
          !selected ||
          !matches(writer.target, selected) ||
          covers(choice, requested) ||
          covers(requested, choice)
        ) {
          return false;
        }
        const release = execution(selected, writer.runtimeModel);
        return release && release !== actual && !covers(choice, release);
      })
    );
  });
}

/** @param {Repair} r - Current replay
 * @returns {string} Eligible reviewer or an actionable failure */
export function requireReviewer(r) {
  const target = reviewTarget(r);
  if (!target) {
    throw conflict(
      'No eligible review model. Check usage reports and select two distinct supported repair models, then retry integration'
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
    repair.reviewer ===
      reviewTarget(repair, repair.reviewIdentity, repair.reviewRuntimeModel)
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
    r.review === job.id ? checkedReviewer(r, job) : r.attempts.at(-1)?.target;
  if (!target || target !== job.metadata.target || !matchesTarget(job)) {
    throw conflict('Repair worker changed. Retry integration');
  }
  return { repair: r, target: effective };
}

/** @param {Repair} r - Current repair
 * @param {Job} job - Finished review
 * @returns {string|undefined} Pinned model if still eligible */
function checkedReviewer(r, job) {
  if (job.state === 'cancelled') {
    throw conflict(
      'Lightweight review cancelled or timed out. Check model availability and retry integration'
    );
  }
  return r.reviewer;
}

/** @param {Job} job - Completed worker
 * @returns {string|undefined} Single model confirmed by the executor */
export function reportedModel({ metadata }) {
  return typeof metadata.model === 'string' &&
    metadata.model === metadata.runtimeModel
    ? metadata.model
    : undefined;
}

/** @param {Repair} repair - Current replay
 * @param {Job} job - Completed review
 * @param {string} target - Selected worker
 * @param {string} commit - Reviewed candidate */
export function recordApproval(repair, job, target, commit) {
  const model = reportedModel(job);
  if (!reviewTarget(repair, target, model)) {
    throw conflict(
      'Unverified review model. Check model usage and retry integration'
    );
  }
  repair.reviewRuntimeModel = model;
  repair.reviewIdentity = target;
  repair.approved = commit;
}
