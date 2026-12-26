import { conflict } from '#core/errors.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';
import { allowsJobBranch } from '#services/job-branch.mjs';

/** @import { PublicationInput, PublicationTarget } from './types.d.ts' */

/**
 * @param {PublicationInput} input - Recorded job and fresh grant
 * @returns {{branch:string,custom:boolean}} The authorized destination
 */
export function publicationBranch(input) {
  const { id, recordedBranch, branch, project } = input;
  const fix =
    branch &&
    branch === recordedBranch &&
    /^vespiary\/j_[a-z0-9]{22}-r[1-9]\d*$/.test(branch);
  const custom =
    !fix &&
    branch !== DEFAULT_BRANCH_PREFIX + id &&
    branch !== FALLBACK_BRANCH_PREFIX + id;
  if (
    !branch ||
    branch === project.defaultBranch ||
    (custom &&
      (!project.defaultBranch ||
        !input.branchRules ||
        branch !== recordedBranch ||
        !allowsJobBranch(branch, project.jobBranchPatterns)))
  ) {
    throw conflict('push refused: protected or non-job branch');
  }
  return { branch, custom };
}

/**
 * An up-to-date push can succeed without sending any update. Never adopt it.
 * @param {PublicationTarget} target - Repository and destination
 * @param {string} old - Advertised object, empty for creation
 * @returns {Promise<undefined | ((status:string)=>Promise<void>)>} Check the porcelain result before saving ownership
 */
export async function checkOwner({ custom, destination, ref, commit }, old) {
  if (!custom) {
    return;
  }
  const record = await custom.owner?.(custom.identity, destination.branch, old);
  if (old && !record) {
    throw conflict('push refused: missing branch ownership record');
  }
  return async status => {
    const flag = old ? ' ' : '*';
    const confirmed = status.split('\n').some(line => {
      const [action, pair] = line.split('\t');
      return action === flag && pair?.endsWith(`:${ref}`);
    });
    if (!confirmed) {
      throw conflict('push refused: cannot confirm job branch update');
    }
    await record?.(commit);
  };
}
