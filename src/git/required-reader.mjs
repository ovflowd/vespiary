import { githubRepository } from './github-repository.mjs';
import { hostDeps } from './host-deps.mjs';
import { requiredContexts } from './required-ci.mjs';

/** @import { HostDeps } from './types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

/**
 * Bind the queue's required checks to the configured GitHub installation.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {string} base - Protected branch
 * @param {HostDeps} [host] - Reaches GitHub
 * @returns {Promise<(sha:string,named?:boolean|'configured',selected?:string[])=>Promise<boolean>>} Required checks reader
 */
export const requiredCheckReader = async (
  ctx,
  project,
  base,
  host = hostDeps(ctx)
) => {
  const { get } = await githubRepository({ ...ctx, host }, project, 'ci');
  return (sha, named, selected) =>
    requiredContexts(path => get(`/${path}`), base, sha, { named, selected });
};

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} base - Protected branch
 * @returns {Promise<(sha: string, named?: boolean|'configured', selected?: string[]) => Promise<boolean>>}
 * The check reader scoped to the selected project and base.
 */
export const checkReader = (ctx, project, base) =>
  (ctx.requiredChecks ?? requiredCheckReader)(ctx, project, base);
