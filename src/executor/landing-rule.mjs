import { conflict } from '#core/errors.mjs';

import { NO_ATTRIBUTES, changes, landsAsReviewed } from './landing-diff.mjs';
import {
  changedPaths,
  mergeTree,
  ownPaths,
  sharedVersion,
} from './shared-version.mjs';

/** @import {Run} from './conflict-hunks.mjs' */
/** @import {Range} from './shared-version.mjs' */
/** @typedef {Range & {result:string}} Landing - Also the commit or tree that lands */

export const newReview =
  'Queue a fix or submit the change on the current target for a new review';

/** @param {Iterable<string>} paths - Files
 * @returns {string} The first few names */
export function named(paths) {
  const names = [...paths];
  const rest = names.length > 5 ? ` and ${names.length - 5} more` : '';
  return names.slice(0, 5).join(', ') + rest;
}

/** Files that differ from the reviewed change applied to the target. Git
 * applies it from the version the review started from, so a clean result holds
 * what the review showed and nothing else.
 * @param {Run} run - Protected Git
 * @param {Landing} landing - What lands and the change it must equal
 * @returns {Promise<Set<string>>} Empty if they are the same */
export async function unlike(run, landing) {
  const { base, head, fork, result } = landing;
  /** @param {string[]} flags - Merge options */
  const compared = async (...flags) => {
    const range = [`--merge-base=${fork}`, base, head];
    const merged = await mergeTree(run, NO_ATTRIBUTES, [...flags, ...range]);
    const changed = await changedPaths(run, merged.tree, result);
    return changed.union(merged.conflicts);
  };
  const merged = await compared('-X', 'no-renames');
  // Git guesses renames from similar content. Both readings have to agree, or
  // a change approved for one file could end up in another.
  const guessed = await compared();
  const found = guessed.difference(merged);
  const reviewed = await changes(run, fork, head);
  const target = await changes(run, fork, base);
  const lands = await changes(run, base, result);
  const changed = { reviewed, target, landing: lands };
  // Even a clean merge leaves out a part of the review if the target has some of
  // the same lines, for example after it moved one that the work deletes.
  const both = new Set(reviewed.keys()).intersection(target);
  const doubtful = merged.union(both);
  for (const path of doubtful) {
    const same = await landsAsReviewed(run, landing, changed, path);
    if (!same) {
      found.add(path);
    }
  }
  return found;
}

/** Files that would not land exactly as a review showed them. The work can also
 * hold changes it took from the target. What the target did to those later
 * stays, so the landing must also equal what the work did on its own. Files the
 * work never edited show nothing but such changes.
 * @param {Run} run - Protected Git
 * @param {Landing} landing - Target, reviewed range and what lands
 * @returns {Promise<Set<string>>} Empty if the review covers all of it */
export async function differences(run, landing) {
  const found = await unlike(run, landing);
  const shared = await sharedVersion(run, landing);
  if (shared === landing.fork) {
    return found;
  }
  const own = await unlike(run, { ...landing, fork: shared });
  if (!found.size) {
    return own;
  }
  const edited = await ownPaths(run, landing, shared);
  return own.union(edited ? found.intersection(edited) : found);
}

/** @param {Set<string>} paths - Files the review did not show like this */
function refuse(paths) {
  if (paths.size) {
    throw conflict(
      `What would land differs from the reviewed change in ${named(paths)}. ${newReview}`
    );
  }
}

/** The rule for every landing, checked where a candidate is built and again
 * right before the push: only what a review has seen may land.
 * @param {Run} run - Protected Git
 * @param {Landing & {repaired?:string[]}} landing - Also the files whose exact result had a review of its own */
export async function assertReviewed(run, { repaired = [], ...landing }) {
  const found = await differences(run, landing);
  refuse(found.difference(new Set(repaired)));
}

/** Merge from the last version both sides know. Whatever the target did later
 * stays, whoever made which change.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range */
async function mergeOwn(run, range) {
  const { base, head } = range;
  const shared = await sharedVersion(run, range);
  return mergeTree(run, base, [`--merge-base=${shared}`, base, head]);
}

/** @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<string>} Tree that lands without another review */
export async function mergeReviewed(run, range) {
  const { tree, conflicts } = await mergeOwn(run, range);
  if (conflicts.size) {
    throw conflict(
      `Reviewed changes conflict with target in ${named(conflicts)}`
    );
  }
  await assertReviewed(run, { ...range, result: tree });
  return tree;
}

/** @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<boolean>} Whether the target has the complete reviewed change */
export async function isContained(run, range) {
  const { tree, conflicts } = await mergeOwn(run, range);
  const target = await run(['rev-parse', `${range.base}^{tree}`]);
  if (conflicts.size || tree !== target.trim()) {
    return false;
  }
  const found = await differences(run, { ...range, result: range.base });
  return !found.size;
}

/** @param {Run} run - Protected Git
 * @param {string} original - Reviewed commit
 * @param {string} replayed - Its copy
 * @param {string} [below] - Commit it was applied to. If that is also the copy, the target must already have the change
 * @returns {Promise<Set<string>>} Files in which the copy differs */
export const unlikeCommit = (run, original, replayed, below = `${replayed}^`) =>
  unlike(run, {
    base: below,
    head: original,
    fork: `${original}^`,
    result: replayed,
  });

/** Every commit of a rebase lands, so the complete change says too little.
 * @param {Parameters<typeof unlikeCommit>} args - Reviewed commit and its copy */
export async function assertCommit(...args) {
  const found = await unlikeCommit(...args);
  refuse(found);
}
