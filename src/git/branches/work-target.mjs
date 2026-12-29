/** @import { Job as ImportedJob } from '#services/types.d.ts' */

/** @typedef {ImportedJob} Job */

const revision = /^[a-f\d]{40,64}$/i;
/** Also the branch of a later round. */
export const jobBranch = /^vespiary\/(j_[a-z\d]{22})/;

/** @param {string} ref - Branch or ref
 * @returns {string} Branch name, preserving a literal origin/ prefix */
export const qualifiedBranchName = ref =>
  ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '');

/** @param {string} ref - Branch, however it is written
 * @returns {string} Its name */
export const branchName = ref =>
  ref.replace(/^(?:refs\/(?:heads\/|remotes\/origin\/)|origin\/)/, '');

/** A repair, a rerun or a job on top of another can name a commit or a job branch
 * instead of the branch its work is for, so the work it came from tells.
 * @param {Pick<Job,'baseRef'|'parentId'|'metadata'>} job - Any job
 * @param {Set<string>} [own] - Branches the work itself is on
 * @returns {{target?:string,from?:string}} Its target, or the job that may name it */
export function targetStep({ baseRef, parentId, metadata }, own) {
  const { targetBranch, rerunOf } = metadata;
  const ref = branchName(String(targetBranch ?? baseRef ?? ''));
  const below = jobBranch.exec(ref)?.[1];
  if (ref && !below && !revision.test(ref) && !own?.has(ref)) {
    return { target: ref };
  }
  return { from: below ?? parentId ?? String(rerunOf) };
}
