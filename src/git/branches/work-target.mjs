/** @import { Job as ImportedJob } from '#services/types.d.ts' */

/** @typedef {ImportedJob} Job */

const revision = /^[a-f\d]{40,64}$/i;
/** Also the branch of a later round. */
export const jobBranch = /^vespiary\/(j_[a-z\d]{22})/;

/** @param {string} ref - Branch or ref
 * @returns {string} Branch name, preserving a literal origin/ prefix */
export const qualifiedBranchName = ref =>
  ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '');

/** @param {string} ref - Checkout request
 * @returns {string|undefined} Branch when the spelling identifies only one
 * possible branch. Unqualified origin/ can be a literal branch or a fallback.
 */
export function requestedBranch(ref) {
  const name = qualifiedBranchName(ref);
  if (
    !ref.startsWith('origin/') &&
    name &&
    name !== 'HEAD' &&
    !name.startsWith('refs/') &&
    !revision.test(name)
  ) {
    return name;
  }
}

/** @param {string} ref - Branch name
 * @returns {string|undefined} Job named by a generated branch */
export const branchJob = ref =>
  jobBranch.exec(ref)?.[1] ?? /^vespiary-(j_[a-z\d]{22})$/.exec(ref)?.[1];

/** @param {string[]} bases - Stored lane addresses
 * @param {string} branch - Canonical checkout branch
 * @returns {string|undefined} The matching lane address */
export const queueAddress = (bases, branch) =>
  bases.find(base => qualifiedBranchName(base) === branch);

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
