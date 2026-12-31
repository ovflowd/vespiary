/** The question to a reviewer which checks of the project a change does not
 * need. */

import { resolveQueue } from '#config/sections/merge-queue.mjs';

import { planFacts } from '../check-plan-records.mjs';
import { plannable, planNote } from '../check-plan.mjs';
import { stepsOf } from '../check-steps.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { Context } from './autopilot.mjs' */

/** The question is extra: no fault here keeps a review from being queued.
 * @param {Context['deps']} deps - Services
 * @param {Project} project - Project
 * @returns {Promise<string|undefined>} The question, if the project's list
 * allows to leave a check out */
export async function planQuestion(deps, project) {
  try {
    const defaults = await deps.settings.get('mergeQueue');
    const policy = resolveQueue(defaults, project.providerOverrides);
    const { steps, unreadable } = stepsOf(policy, project);
    if (!policy.enabled || unreadable || !steps.some(plannable)) {
      return;
    }
    const about = { steps, folder: '' };
    const { facts } = await planFacts(deps, project.id, about);
    return planNote(steps, facts);
  } catch (error) {
    deps.log.warn({ err: error }, 'Could not ask which checks are needed');
  }
}
