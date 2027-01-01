/** The question to a reviewer which checks of the project a change does not
 * need. */

import { resolveQueue } from '#config/sections/merge-queue.mjs';

import { planFacts } from '../check-plan-records.mjs';
import { plannable, planNote } from '../check-plan.mjs';
import { stepsOf } from '../check-steps.mjs';
import { ASKED, personLands, trialSteps, untried } from '../check-trials.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { Context } from './autopilot.mjs' */

/** The question is extra: no fault here keeps a review from being queued.
 * @param {Context['deps']} deps - Services
 * @param {Project} project - Project
 * @returns {Promise<string|undefined>} The question, if the project's list
 * allows to leave a check out, or a check can be tried */
export async function planQuestion(deps, project) {
  try {
    const defaults = await deps.settings.get('mergeQueue');
    const policy = resolveQueue(defaults, project.providerOverrides);
    const { steps, unreadable } = stepsOf(policy, project);
    const open = untried(steps, project);
    const some = steps.some(plannable);
    if (!policy.enabled || unreadable || !(some || open.names.size)) {
      return;
    }
    const about = { steps, folder: '' };
    const { facts } = await planFacts(deps, project.id, about);
    const asked = /** @type {any} */ (await deps.kv.get(ASKED, project.id));
    const trial = trialSteps(open, facts, asked);
    const queued =
      project.sourceKind === 'git' && Boolean(project.pushBranches);
    let tried = false;
    if (trial.names.size && queued) {
      tried = await personLands(deps, project, policy);
    }
    return planNote(tried ? trial.list : steps, facts);
  } catch (error) {
    deps.log.warn({ err: error }, 'Could not ask which checks are needed');
  }
}
