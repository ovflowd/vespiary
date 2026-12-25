import { policyFor } from './queue-policy.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** One project must not hold up the others.
 * @param {ModuleContext} ctx - Leader
 * @param {(ctx:ModuleContext,p:Project,base:string)=>Promise<void>} work - Step for each target
 * @param {AbortSignal} [signal] - Ends the pass before its next branch */
export async function eachQueue(ctx, work, signal) {
  const projects = await ctx.services.projects.list();
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      continue;
    }
    try {
      const policy = await policyFor(ctx, p);
      for (const base of policy.enabled ? policy.bases : []) {
        if (signal?.aborted) {
          return;
        }
        await work(ctx, p, base);
      }
    } catch (error) {
      ctx.log.warn({ err: error }, 'Merge queue tick failed');
    }
  }
}
