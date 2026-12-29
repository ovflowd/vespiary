import { githubRepository } from './github-repository.mjs';
import { hostDeps } from './host-deps.mjs';
import { requiredChecks, requiredContexts } from './required-ci.mjs';

/** @import { Observation, Requirement } from './required-ci.mjs' */
/** @typedef {((sha:string,named?:boolean,selected?:string[],options?:{observe?:(result:Observation)=>void,presenceOnly?:boolean,protectedCI?:boolean})=>Promise<boolean>) & {requirements?:()=>Promise<Requirement[]>}} CheckReader */
/** @import { HostDeps } from './types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

/**
 * Bind the queue's required checks to the configured GitHub installation.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {string} base - Protected branch
 * @param {HostDeps} [host] - Reaches GitHub
 * @returns {Promise<CheckReader>} Required checks reader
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
    requiredContexts(read, base, sha, { named, selected, ...options });
  /** @returns {Promise<Requirement[]>} Current base requirements */
  ready.requirements = async () => {
    const rule = await requiredChecks(read, base, true);
    return rule.checks;
  };
  return ready;
};
