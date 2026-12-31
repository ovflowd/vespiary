import { conflict } from '#core/errors.mjs';

import { NO_ATTRIBUTES, changes, landsAsReviewed } from './landing-diff.mjs';
import { unlikeByPath } from './path-merge.mjs';
import {
  changedPaths,
  mergeTree,
  ownPaths,
  sharedVersion,
} from './shared-version.mjs';

/** @import {Run} from './conflict-hunks.mjs' */
/** @import {Changes} from './types.d.ts' */
/** @import {Merged,Range} from './shared-version.mjs' */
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

/** Git before 2.50 crashes on some renamed directories. Any other failure says
 * nothing about the merge.
 * @param {unknown} error - Why a merge has no result */
const ignoreCrash = error => {
  if (!/SIGABRT|Assertion .* failed/.test(String(error))) {
    throw error;
  }
};

/** Files that differ from the reviewed change if Git follows them to new names.
 * @param {Run} run - Protected Git
 * @param {Landing} landing - What lands and the change it must equal
 * @param {Record<'reviewed'|'target'|'landing',Changes>} changed - Files that differ between the versions
 * @returns {Promise<Set<string>|undefined>} Files that conflict or land otherwise, unknown if Git crashes */
const unlikeRenamed = async (
  run,
  landing,
  { reviewed, target, landing: lands }
) => {
  const { base, head, fork, result } = landing;
  // A user can turn renames off, and Git 2.50 or newer obeys that here.
  const flags = ['-X', 'find-renames', `--merge-base=${fork}`];
  const args = [...flags, base, head];
  const merged = await mergeTree(run, NO_ATTRIBUTES, args).catch(ignoreCrash);
  if (!merged) {
    return;
  }
  const differing = await changedPaths(run, merged.tree, result);
  const names = [...differing.union(merged.conflicts)];
  /**
   * @param {string} path - Name from the merge
   * @returns {boolean} True when any of the three comparisons contains the path.
   */
  const isChanged = path =>
    [reviewed, target, lands].some(files => files.has(path));
  return new Set(
    names.map(name => {
      // Git adds the side to a name that the other side uses for something else.
      const side = [base, head].find(commit => name.includes(`~${commit}`));
      return side && !isChanged(name)
        ? name.slice(0, name.lastIndexOf(`~${side}`))
        : name;
    })
  );
};

/** Files that differ from the reviewed change applied to the target. Git
 * applies it from the version the review started from, so a clean result holds
 * what the review showed and nothing else.
 * @param {Run} run - Protected Git
 * @param {Landing} landing - What lands and the change it must equal
 * @returns {Promise<Set<string>>} Empty if they are the same */
export async function unlike(run, landing) {
  const { base, head, fork, result } = landing;
  const reviewed = await changes(run, fork, head);
  const target = await changes(run, fork, base);
  const lands = await changes(run, base, result);
  const changed = { reviewed, target, landing: lands };
  const files = new Set(reviewed.keys()).union(lands);
  const guessed = await unlikeRenamed(run, landing, changed);
  if (!guessed) {
    return files;
  }
  // Git guesses renames from similar content. A merge of each file on its own
  // has to agree, or a change approved for one file could end up in another. If
  // the landing differs from both, the lines decide.
  const both = new Set(reviewed.keys()).intersection(target);
  const alone = await unlikeByPath(run, changed, guessed.intersection(both));
  const found = guessed.difference(alone);
  // Even a clean merge leaves out a part of the review if the target has some of
  // the same lines, for example after it moved one that the work deletes.
  for (const path of files) {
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
 * @param {string} [known] - `sharedVersion` of the same commits, if the caller has it
 * @returns {Promise<Set<string>>} Empty if the review covers all of it */
export async function differences(run, landing, known) {
  const found = await unlike(run, landing);
  if (known === landing.fork) {
    return found;
  }
  // Any other version can be a commit that Git only made for the caller. No ref
  // holds it, so it can be gone by now and is made again.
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
const refuse = paths => {
  if (paths.size) {
    throw conflict(
      `What would land differs from the reviewed change in ${named(paths)}. ${newReview}`
    );
  }
};

/** The rule for every landing, checked where a candidate is built and again
 * right before the push: only what a review has seen may land.
 * @param {Run} run - Protected Git
 * @param {Landing & {repaired?:string[]}} landing - Also the files whose exact result had a review of its own
 * @param {string} [known] - `sharedVersion` of the same commits, if the caller has it */
export async function assertReviewed(run, landing, known) {
  const { repaired = [], ...rest } = landing;
  const found = await differences(run, rest, known);
  refuse(found.difference(new Set(repaired)));
}

/** Merge from the last version both sides know. Whatever the target did later
 * stays, whoever made which change.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @param {string} [attributes] - Commit whose merge attributes apply
 * @returns {Promise<Merged & {shared?:string}>} Also the version it merged from. Every reviewed file is in conflict if Git crashes */
const mergeOwn = async (run, range, attributes = range.base) => {
  const { base, head, fork } = range;
  try {
    const shared = await sharedVersion(run, range);
    const args = [`--merge-base=${shared}`, base, head];
    const merged = await mergeTree(run, attributes, args);
    return { ...merged, shared };
  } catch (error) {
    ignoreCrash(error);
    const conflicts = await changedPaths(run, fork, head);
    return { tree: base, conflicts };
  }
};

/** A merge driver that the target names, such as `union`, can combine lines
 * that otherwise conflict.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<boolean>} Whether Git merges it without any driver */
export async function mergesUnaided(run, range) {
  const { conflicts } = await mergeOwn(run, range, NO_ATTRIBUTES);
  return !conflicts.size;
}

/** @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<string>} Tree that lands without another review */
export async function mergeReviewed(run, range) {
  const { tree, conflicts, shared } = await mergeOwn(run, range);
  if (conflicts.size) {
    throw conflict(
      `Reviewed changes conflict with target in ${named(conflicts)}`
    );
  }
  await assertReviewed(run, { ...range, result: tree }, shared);
  return tree;
}

/** @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @param {string} [known] - Tree of the target, if the caller has it
 * @returns {Promise<boolean>} Whether the target has the complete reviewed change */
export async function isContained(run, range, known) {
  const { tree, conflicts, shared } = await mergeOwn(run, range);
  if (conflicts.size) {
    return false;
  }
  let target = known;
  if (!target) {
    const out = await run(['rev-parse', `${range.base}^{tree}`]);
    target = out.trim();
  }
  if (tree !== target) {
    return false;
  }
  const landing = { ...range, result: range.base };
  const found = await differences(run, landing, shared);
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
