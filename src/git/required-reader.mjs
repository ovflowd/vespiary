import { githubRepository } from './github-repository.mjs';
import { resolveProject } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { requiredCI, requiredContexts } from './required-ci.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Transport} from './types.d.ts' */

/**
 * Bind the queue's required checks to the configured GitHub installation.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {string} base - Protected branch
 * @param {() => Promise<Transport|null>} transport - The queue's Git credential
 * @returns {Promise<(sha:string)=>Promise<boolean>>} Required checks reader
 */
export const requiredCheckReader = async (ctx, project, base, transport) => {
  const { account } = await resolveProject(ctx.services, project);
  if (account?.connection && account.hostType === 'github') {
    const { get } = await githubRepository(
      { ...ctx, host: hostDeps(ctx) },
      project,
      'ci'
    );
    return sha => requiredContexts(path => get(`/${path}`), base, sha);
  }
  const credential = await transport();
  return sha => requiredCI(project.source, base, sha, credential);
};
