/** @param {string} ref - Branch or ref
 * @returns {string} Branch name, preserving a literal origin/ prefix */
export const qualifiedBranchName = ref =>
  ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '');

/** @param {string[]} bases - Stored lane addresses
 * @param {string|undefined} branch - Canonical checkout branch
 * @returns {string|undefined} The matching lane address */
export const queueAddress = (bases, branch) =>
  bases.find(base => qualifiedBranchName(base) === branch);
