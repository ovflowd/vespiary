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
  const target = job.provider + (job.model ? `:${job.model}` : '');
  return [target, job.provider].includes(job.metadata.target);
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

/** A provider default can resolve to any of its models. Earlier proposals
 * can still be part of a rebase through the saved answers.
 * @param {Repair} repair - Current replay
 * @returns {string|undefined} First eligible target in the configured order */
export function reviewTarget({ models, attempts, prefix }) {
  const writers = prefix?.length ? attempts : attempts.slice(-1);
  return models.find(target => {
    const [provider, ...model] = target.toLowerCase().split(':');
    return writers.every(({ target: writer }) => {
      const [other, ...name] = writer.toLowerCase().split(':');
      return model.length && name.length
        ? model.join(':') !== name.join(':')
        : provider !== other;
    });
  });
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
    repair.reviewer === reviewTarget(repair)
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
  const target =
    r.review === job.id ? reviewTarget(r) : r.attempts.at(-1)?.target;
  if (!target || target !== job.metadata.target || !matchesTarget(job)) {
    throw conflict('Repair worker changed. Retry integration');
  }
  return { repair: r, target };
}
