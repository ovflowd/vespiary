import { conflict } from '#core/errors.mjs';
import { allowsJobBranch, publishableBranch } from '#services/job-branch.mjs';

/** @import { PublicationInput, PublicationTarget } from './types.d.ts' */

/**
 * @param {PublicationInput} input - Recorded job and fresh grant
 * @returns {{branch:string,custom:boolean}} The authorized destination
 */
export function publicationBranch(input) {
  const { id, recordedBranch, branch, project } = input;
  const custom = !publishableBranch(id, branch ?? '', recordedBranch);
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
    if (!confirmedUpdate(status, ref, flag)) {
      throw conflict('push refused: cannot confirm job branch update');
    }
    await record?.(commit);
  };
}

/** @param {string} status - Porcelain push output
 * @param {string} ref - Destination
 * @param {string} flag - Expected update kind
 * @returns {boolean} Whether Git confirmed this exact update */
function confirmedUpdate(status, ref, flag) {
  return status.split('\n').some(line => {
    const [action, pair] = line.split('\t');
    return action === flag && pair?.endsWith(`:${ref}`);
  });
}

/** Only a confirmed fast-forward displaces the advertised commit.
 * @param {PublicationTarget} target - Authorized destination
 * @param {string} status - Porcelain result
 * @param {string} previous - Advertised SHA */
export async function observeUpdate(target, status, previous) {
  const { destination, commit, ref, observe } = target;
  const move = confirmedUpdate(status, ref, ' ') ? { previous } : undefined;
  await observe?.(destination.branch, commit, move);
}
