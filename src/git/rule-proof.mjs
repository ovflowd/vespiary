import { MIN_PRIORITY } from '#services/constants.mjs';

import { enqueueCheck } from './queue/check-jobs.mjs';
import { policyFor } from './queue/policy.mjs';

/** @import { Enqueue } from '#services/rule-proof.mjs' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Queues the proof of a check rule on the tip of the target branch, after all
 * other work.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - The project
 * @param {string} digest - The rule that was reviewed
 * @param {(project: Project) => Promise<void>} confirm - Asks the person, with
 * the project locked
 * @returns {Promise<void>}
 */
export const startProof = async (ctx, project, digest, confirm) => {
  const { bases } = await policyFor(ctx, project);
  await ctx.services.projects.probeCheck(project.id, digest, {
    confirm,
    /** @type {Enqueue} */
    enqueue: (current, { kind, checks, ruleProof }) =>
      enqueueCheck(
        ctx,
        current,
        {},
        {
          ref: bases[0],
          checks: checks.map(c => c.command),
          comparison: { readers: checks.map(c => c.reader ?? null) },
          title: `Prove check rule ${kind}`,
          priority: MIN_PRIORITY,
          ruleProof,
        }
      ),
  });
};
