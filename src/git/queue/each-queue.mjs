import { closeInactiveCheckIncidents } from './check-incidents.mjs';
import { laneKey, policyFor } from './policy.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** One project must not hold up the others.
 * @param {ModuleContext} ctx - Leader
 * @param {(ctx:ModuleContext,p:Project,base:string)=>Promise<void>} work - Step for each target
 * @param {AbortSignal} [signal] - Ends the pass before its next branch */
export async function eachQueue(ctx, work, signal) {
  const projects = await ctx.services.projects.list();
  /** @type {Map<string,Map<string,string>|undefined>} */
  const active = new Map();
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      active.set(p.id, new Map());
      continue;
    }
    active.set(p.id, undefined);
    try {
      const policy = await policyFor(ctx, p);
      const bases = policy.enabled ? policy.bases : [];
      active.set(p.id, new Map(bases.map(base => [base, laneKey(p, base)])));
      for (const base of bases) {
        if (signal?.aborted) {
          return;
        }
        await work(ctx, p, base);
      }
    } catch (error) {
      ctx.log.warn({ err: error }, 'Merge queue tick failed');
    }
  }
  await closeInactiveCheckIncidents(ctx, active, signal);
}
