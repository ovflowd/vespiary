import { z } from 'zod';

import { qualifiedBranchName } from './branches/work-target.mjs';
import { githubRepository } from './github-repository.mjs';
import { hostDeps } from './host-deps.mjs';
import {
  namesChecks,
  NoRequiredChecks,
  requiredChecks,
  requiredContexts,
} from './required-ci.mjs';

/** @import { Observation, Requirement } from './required-ci.mjs' */
/** @typedef {((sha:string,named?:boolean|'configured',selected?:string[],options?:{observe?:(result:Observation)=>void,presenceOnly?:boolean,protectedCI?:boolean,advisory?:boolean})=>Promise<boolean>) & {requirements?:()=>Promise<Requirement[]>}} CheckReader */
/** @import { HostDeps } from './types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

/**
 * Bind the queue's required checks to the configured GitHub installation.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {string} base - Protected branch
 * @param {HostDeps} [host] - Reaches GitHub
 * @returns {Promise<CheckReader>} Required checks reader. With 'configured', it
 * only looks whether the branch names any check
 */
export const requiredCheckReader = async (
  ctx,
  project,
  base,
  host = hostDeps(ctx)
) => {
  const { get } = await githubRepository({ ...ctx, host }, project, 'ci');
  /** @param {string} path - Repository endpoint
   * @returns {Promise<any>} GitHub response */
  const read = path => get(`/${path}`);
  /** @type {CheckReader} */
  const ready = (sha, named, selected, options) =>
    named === 'configured'
      ? namesChecks(read, base)
      : requiredContexts(read, base, sha, { named, selected, ...options });
  /** @returns {Promise<Requirement[]>} Current base requirements */
  ready.requirements = async () => {
    const rule = await requiredChecks(read, base, true);
    return rule.checks;
  };
  return ready;
};

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} base - Protected branch
 * @returns {Promise<CheckReader>}
 * The check reader scoped to the selected project and base.
 */
export const checkReader = (ctx, project, base) =>
  (ctx.requiredChecks ?? requiredCheckReader)(
    ctx,
    project,
    qualifiedBranchName(base)
  );

const tip = z.object({
  object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
});

/** Check what GitHub reports for the target branch today, before a grant.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {{base:string,selected?:string[]}} target - Branch and additional checks
 * @param {HostDeps} [host] - Reaches GitHub
 * @returns {Promise<'passing'|'missing'|'waiting'|'failing'|'unknown'>} Advisory status */
export async function grantChecks(
  ctx,
  project,
  { base, selected },
  host = hostDeps(ctx)
) {
  try {
    const { get } = await githubRepository({ ...ctx, host }, project, 'ci');
    const ref = await get(`/git/ref/heads/${encodeURIComponent(base)}`);
    const {
      object: { sha },
    } = tip.parse(ref);
    const passed = await requiredContexts(path => get(`/${path}`), base, sha, {
      named: true,
      selected,
      advisory: true,
    });
    return passed ? 'passing' : 'waiting';
  } catch (error) {
    if (error instanceof NoRequiredChecks) {
      return 'missing';
    }
    if (
      error instanceof Error &&
      error.message.startsWith('Required CI failed:')
    ) {
      return 'failing';
    }
    return 'unknown';
  }
}
