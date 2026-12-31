/** A host's answer about a branch can arrive after a newer push of Vespiary. */

import { fromJson } from '#store/columns.mjs';

import { getValue } from '../kv.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps } from '../types.d.ts' */
/** @typedef {{key:string, at:number}} Asked - The note of the last push to a branch, and since when the host was asked about it, by the clock the servers share */

/** The push is noted before its job stores the result.
 * @param {ServiceDeps} deps - Transaction
 * @param {Asked} [asked] - When the host was asked, unless Vespiary just pushed
 * @returns {Promise<boolean>} Whether somebody pushed for Vespiary since */
export async function pushedSince(deps, asked) {
  if (!asked) {
    return false;
  }
  const note = await getValue(deps, 'git-created', asked.key);
  return note?.pushedAt > asked.at;
}

/** A satellite leaves no note here, so the end of the job that pushed counts.
 * @param {Row|undefined} work - Work under review
 * @param {Asked} [asked] - When the host was asked
 * @returns {boolean} Whether its push may be newer than the answer */
export const endedSince = (work, asked) =>
  asked !== undefined &&
  fromJson(work?.metadata, {}).pushed === true &&
  Number(work?.finished_at) > asked.at;
