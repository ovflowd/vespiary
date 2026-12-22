import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { digest } from './queue-policy.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @typedef {Settings['mergeQueue']} Policy */

/** Bind queued disclosures and repair verification to the effective policy.
 * @param {Policy} policy - Queue configuration
 * @param {Settings} settings - Instance defaults */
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
 * @param {Job} source - Original worker */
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

/** @param {Job} job - Queue worker */
export const hunkJob = job =>
  job.createdBy === 'merge-queue' && job.metadata?.hunkOnly === true;

/** @param {Job} job - Queued worker
 * @param {Project} project - Latest project
 * @param {Settings} settings - Current defaults */
export function checkWorker(job, project, settings) {
  const policy = landPolicy.parse({
    ...settings.mergeQueue,
    .../** @type {object} */ (project.providerOverrides.land),
    .../** @type {object} */ (project.providerOverrides.mergeQueue),
  });
  const target = job.provider + (job.model ? `:${job.model}` : '');
  if (
    !policy.enabled ||
    !policy.conflicts ||
    job.metadata.repairPolicy !== fingerprint(policy, settings) ||
    ![target, job.provider].includes(job.metadata.target)
  ) {
    throw conflict('Repair policy or model changed');
  }
}

/** A waived review leaves a changed patch to the owner. Agent integrations have
 * no comparison, so they need the same consent as repairs.
 * @param {Policy} policy - Queue requirements
 * @param {import('./merge.mjs').Entry} entry - Tested work */
export function allowGrant(policy, entry) {
  const { repair, agentMade, candidate } = entry;
  const vetted =
    !repair ||
    repair.report.equivalent === true ||
    Boolean(candidate && repair.approved === candidate);
  return (
    policy.approvalMode === 'standing' &&
    vetted &&
    (policy.autoLandAfterRepair || (!repair && !agentMade))
  );
}
