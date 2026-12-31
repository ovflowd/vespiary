// What an owner left out of a grant stays known when the grant is gone.

import { expiry } from './grant-basis.mjs';
import { digest } from './policy.mjs';

/** @import { Entry, Lane } from './types.d.ts' */

/** @param {Entry} entry - Reviewed work
 * @returns {string} A single review of an exact change */
export const reviewKey = ({ id, head, review }) =>
  digest(JSON.stringify([id, head, review]));

/** @param {Entry} entry - Reviewed work
 * @returns {string} An exact change, whoever reviewed it */
export const commitKey = ({ id, head }) => digest(JSON.stringify([id, head]));

/** Bounds what a queue remembers of commits long gone. */
const DECLINED_KEPT = 500;

/** @param {Pick<Lane,'entries'|'declined'>} lane - Current queue
 * @param {{covered?:string[],excludedCommits?:string[]}} [coverage] - Of the new grant
 * @returns {string[]|undefined} Every commit left out, without those ticked now */
export const declinedAfter = (lane, coverage) => {
  const covered = new Set(coverage?.covered);
  const ticked = new Set(
    lane.entries.filter(entry => covered.has(reviewKey(entry))).map(commitKey)
  );
  const all = new Set([
    ...(lane.declined ?? []),
    ...(coverage?.excludedCommits ?? []),
  ]);
  const kept = [...all].filter(key => !ticked.has(key));
  return kept.length ? kept.slice(-DECLINED_KEPT) : undefined;
};

/** A grant that ends leaves behind what its giver left out, also one from
 * before the queue noted that when it was given, and why it ended.
 * @param {Pick<Lane,'entries'|'grant'|'declined'|'grantEnded'>} lane - Queue to change
 * @param {number} now - Server time
 * @param {Lane['grantEnded']} ended - Why, and who did it */
export const dropGrant = (lane, now, ended) => {
  if (lane.grant) {
    lane.grantEnded = expiry(lane.grant, now) ?? ended;
  }
  lane.declined = declinedAfter(lane, lane.grant);
  delete lane.grant;
};
