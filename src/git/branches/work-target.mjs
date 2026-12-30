import { qualifiedBranchName } from '#web/lib/queue-address.mjs';

export { qualifiedBranchName, queueAddress } from '#web/lib/queue-address.mjs';

const revision = /^[a-f\d]{40,64}$/i;
/** Also the branch of a later round. */
export const jobBranch = /^vespiary\/(j_[a-z\d]{22})(?:-r[1-9]\d*)?$/;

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

/** @param {string} ref - Branch, however it is written
 * @returns {string} Its name */
export const branchName = ref =>
  ref.replace(/^(?:refs\/(?:heads\/|remotes\/origin\/)|origin\/)/, '');
