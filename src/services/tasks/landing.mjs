/** Whether the work of a task can get to where it counts. */

import { queueAddress } from '#git/branches/work-target.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { joinsByItself, policyFor } from '#git/queue/policy.mjs';

import { createKvService } from '../kv.mjs';
import { policyFor as reviewPolicyFor } from '../review/policy.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { TaskDeps } from './types.d.ts' */

/**
 * @param {TaskDeps} deps - The settings
 * @param {Project} project - A Git project
 * @returns {Promise<boolean>} Whether its jobs open pull requests
 */
const opensPulls = async ({ settings }, project) => {
  const defaults = await settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, project.providerOverrides);
  const actions =
    policy.delivery === 'rules'
      ? [policy.fallback, ...policy.rules.map(rule => rule.action)]
      : [policy.delivery];

  return actions.includes('pull-request');
};

/**
 * @param {TaskDeps} deps - The store and settings
 * @param {Project} project - A Git project
 * @returns {Promise<boolean>} Whether reviewed work joins its merge queue by
 * itself
 */
const queuesByItself = async (deps, project) => {
  const { settings } = deps;
  const ctx = { services: { settings, kv: createKvService(deps) } };
  const queue = await policyFor(ctx, project);
  const review = await reviewPolicyFor(settings, project);

  return Boolean(
    queue.enabled &&
    queueAddress(queue.bases, project.defaultBranch ?? undefined) &&
    review.enabled &&
    review.autoQueue &&
    joinsByItself(project, queue, true)
  );
};

/**
 * Why nothing would land the work of a task.
 *
 * @param {TaskDeps} deps - The store and settings
 * @param {Project} project - The task's project
 * @returns {Promise<string | null>} One sentence, or null when it can land
 */
export const landingRefusal = async (deps, project) => {
  if (project.sourceKind !== 'git') {
    return 'A folder project cannot land the work of a task. Queue a job for it instead.';
  }

  if (!project.pushBranches) {
    return 'Turn on branch pushes for this project first, so the work can land.';
  }

  const pulls = await opensPulls(deps, project);

  if (pulls) {
    return null;
  }

  const queues = await queuesByItself(deps, project);

  return queues
    ? null
    : 'Nothing would land this work. Turn on the merge queue with reviews for this project, or pull requests.';
};
