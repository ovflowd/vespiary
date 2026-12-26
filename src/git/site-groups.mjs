/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Look up one project at a time so each caller finishes its inspections
 * before the next project's repository is resolved.
 * @template {{projectId:string}} T
 * @param {ModuleContext} ctx - Daemon
 * @param {T[]} sites - Recorded locations
 */
export async function* gitSiteGroups(ctx, sites) {
  for (const [id, group] of Map.groupBy(sites, site => site.projectId)) {
    const project = await ctx.services.projects.find(id, { idOnly: true });

    if (project?.sourceKind === 'git') {
      yield { project, group, repo: ctx.paths.repo(project.name) };
    }
  }
}
