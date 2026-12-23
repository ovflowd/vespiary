import { conflict } from '#core/errors.mjs';

import {
  changedLines,
  onlyAdds,
  patch,
  patchKey,
  tally,
  telling,
} from './landing-diff.mjs';
import {
  changedPaths,
  fileNames,
  mergeTree,
  renames,
  sharedVersion,
} from './shared-version.mjs';

/** @import {Run} from './conflict-hunks.mjs' */
/** @import {Merged,Range} from './shared-version.mjs' */
/** @typedef {{shared:string,merged:Merged}} Landing - Version both sides know, and the target with the work's change since then */
/** @typedef {(paths:Iterable<string>)=>Set<string>} Names - Adds the other names of renamed files */
/** @typedef {Landing & {unseen:Set<string>,names:Names}} Prepared - Also the files in which the work changes lines of the target that the review did not show */

const review =
  'Queue a fix or submit the change on the current target for a new review';

/** @param {Iterable<string>} paths - Files
 * @returns {string} The first few names */
export function named(paths) {
  const names = [...paths];
  const rest = names.length > 5 ? ` and ${names.length - 5} more` : '';
  return names.slice(0, 5).join(', ') + rest;
}

/** @param {Iterable<string>} paths - Files the target took back a change to */
const reverted = paths =>
  conflict(
    `Landing could restore a change the target removed, or drop a part of this work, in ${named(paths)}. The queue cannot tell which is right. ${review}`
  );

/** @param {Iterable<string>} paths - Files that need another look */
const unreviewed = paths =>
  conflict(
    `The work changes lines of the target that its review did not show, in ${named(paths)}. ${review}`
  );

/** What the target took back of one of its commits. Where Git can apply the
 * commit once more, the target is back to the version before it. Git can also
 * repeat a change it fails to recognize, so the lines have to agree.
 * @param {Run} run - Protected Git
 * @param {string} sha - Commit
 * @param {string} target - Version that may have taken it back
 * @returns {Promise<{undone:Map<string,string[]|undefined>,whole:boolean}>} Lines by the target's name of the file, unknown for a binary file, and whether that is all of the commit */
async function takenBack(run, sha, target) {
  const { tree } = await mergeTree(run, target, [
    '-X',
    'ours',
    `--merge-base=${sha}^`,
    target,
    sha,
  ]);
  const again = await changedPaths(run, target, tree);
  /** @type {Map<string,string[]|undefined>} */
  const undone = new Map();
  if (!again.size) {
    return { undone, whole: false };
  }
  const own = await changedPaths(run, `${sha}^`, sha);
  const moved = await renames(run, `${sha}^`, target);
  let whole = true;
  for (const path of own) {
    const now = moved.get(path) ?? path;
    if (!again.has(now)) {
      whole = false;
      continue;
    }
    const change = await changedLines(run, [`${sha}^`, sha], [path]);
    const repeated = await changedLines(run, [target, tree], [now]);
    const later = await changedLines(run, [sha, target], new Set([path, now]));
    if (!change || !repeated || !later) {
      undone.set(now, undefined);
      continue;
    }
    const since = tally(later);
    const lines = repeated.filter(line => {
      const sum = since.get(line.slice(1)) ?? { added: 0, removed: 0 };
      return line.startsWith('+')
        ? sum.removed > sum.added
        : sum.added > sum.removed;
    });
    whole &&= lines.length >= change.filter(telling).length;
    if (lines.length) {
      undone.set(now, lines);
    }
  }
  return { undone, whole };
}

/** Whether the review showed everything that some steps do to a file. Lines the
 * work took from the target arrived after the review started, so changing one
 * of them again would go unnoticed.
 * @param {Run} run - Protected Git
 * @param {Iterable<string>} paths - One file, or all its names
 * @param {[string,string]} reviewed - Reviewed range
 * @param {[string,string][]} steps - Changes that must add up to no more than it */
async function shown(run, paths, reviewed, steps) {
  const all = [];
  for (const range of [reviewed, ...steps]) {
    // A reviewer sees a renamed file without the lines that stay the same.
    const lines = await changedLines(run, range, paths, ['-M']);
    if (!lines) {
      return false;
    }
    all.push(lines);
  }
  const [visible, ...parts] = all.map(tally);
  const texts = new Set(parts.flatMap(part => [...part.keys()]));
  return [...texts].every(text => {
    const [seen, ...counts] = [visible, ...parts].map(
      part => part.get(text) ?? { added: 0, removed: 0 }
    );
    /** @param {(count:{added:number,removed:number})=>number} size - One kind of change */
    const covers = size =>
      counts.reduce((sum, count) => sum + size(count), 0) <= size(seen);
    // A line that only moved cancels out, and a common one can come and go in
    // different places.
    return (
      (covers(c => c.added) && covers(c => c.removed)) ||
      (covers(c => Math.max(0, c.added - c.removed)) &&
        covers(c => Math.max(0, c.removed - c.added)))
    );
  });
}

/** Single-parent commits that touch some files.
 * @param {Run} run - Protected Git
 * @param {string[]} range - Revisions
 * @param {Set<string>} paths - Files */
async function touching(run, range, paths) {
  if (!paths.size) {
    return [];
  }
  const out = await run([
    '--literal-pathspecs',
    'rev-list',
    '--full-history',
    '--min-parents=1',
    '--max-parents=1',
    ...range,
    '--',
    ...paths,
  ]);
  return out.split('\n').filter(Boolean);
}

/** @param {string} path - File
 * @param {Names} names - Known renames
 * @returns {Set<string>[]} The file by itself, and by all its names if it has more */
function groups(path, names) {
  const all = names([path]);
  return all.size > 1 ? [new Set([path]), all] : [all];
}

/** Files in which the landing changes lines the work took from the target.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @param {{shared:string,tree:string,names:Names}} landing - Version both sides know, content that lands and known renames */
async function unseenChanges(
  run,
  { base, head, fork },
  { shared, tree, names }
) {
  const taken = await changedPaths(run, fork, shared);
  const lands = await changedPaths(run, base, tree);
  /** @type {Set<string>} */
  const unseen = new Set();
  for (const path of taken) {
    // Compared by one name alone, a renamed file can hide what changes in it.
    for (const group of groups(path, names)) {
      const here = lands.intersection(group);
      if (!here.size) {
        continue;
      }
      const visible = await shown(
        run,
        group,
        [fork, head],
        [
          [fork, shared],
          [base, tree],
        ]
      );
      if (!visible) {
        here.forEach(name => unseen.add(name));
      }
    }
  }
  return unseen;
}

/** If the target took back a commit that the work contains, only the owner knows
 * whether it should land again. If the work changed lines of the target that
 * the review did not show, the result needs another review.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<Prepared>} What may land once its conflicts are resolved */
export async function prepareLanding(run, range) {
  const { base, head, fork } = range;
  const { shared, unclear } = await sharedVersion(run, range);
  const names = await fileNames(run, { ...range, shared });
  // Whatever the target did later stays, whoever made which change.
  const merged = await mergeTree(run, base, [
    `--merge-base=${shared}`,
    base,
    head,
  ]);
  if (shared === fork) {
    return { shared, merged, unseen: new Set(), names };
  }
  const contested = await changedPaths(run, base, head);
  const doubtful = names(unclear).intersection(contested);
  const later = await changedPaths(run, shared, base);
  const line = await run(['rev-list', '--first-parent', head, `^${fork}`]);
  const branch = new Set(line.split('\n'));
  const moved = await renames(run, shared, base);
  const commits = await touching(run, [shared, `^${fork}`], names(later));
  for (const sha of commits) {
    const { undone, whole } = await takenBack(run, sha, base);
    // The target often reworks its own changes, and its version stays. A part
    // of this work that landed is approved, so even a partial loss counts.
    if (whole || (undone.size && branch.has(sha))) {
      // The work can already know that the target took it back.
      const before = await takenBack(run, sha, shared);
      const known = new Set(
        [...before.undone.keys()].map(path => moved.get(path) ?? path)
      );
      for (const path of contested.intersection(undone)) {
        if (!known.has(path)) {
          doubtful.add(path);
        }
      }
    }
  }
  if (doubtful.size) {
    throw reverted(doubtful);
  }
  // Lines in conflict stay as the target has them until something resolves them.
  const { tree } = await mergeTree(run, base, [
    '-X',
    'ours',
    `--merge-base=${shared}`,
    base,
    head,
  ]);
  const unseen = await unseenChanges(run, range, { shared, tree, names });
  return { shared, merged, unseen, names };
}

/** @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<string>} Tree that lands without a repair */
export async function mergeReviewed(run, range) {
  const { merged, unseen } = await prepareLanding(run, range);
  if (merged.conflicts.size) {
    throw conflict('Reviewed changes conflict with target');
  }
  if (unseen.size) {
    throw unreviewed(unseen);
  }
  return merged.tree;
}

/** Files that differ from Git's own merge. Where Git reports a conflict, a
 * result that only adds the reviewed lines is as good, since it loses nothing.
 * A new name says nothing about what the target did to the file it comes from.
 * @param {Run} run - Protected Git
 * @param {{base:string,head:string,result:string}} landing - Target, reviewed head and candidate
 * @param {Landing} expected - Git's merge */
async function alteredPaths(run, { base, head, result }, { shared, merged }) {
  const { tree, conflicts } = merged;
  const changed = await changedPaths(run, tree, result);
  const altered = [];
  for (const path of changed.union(conflicts)) {
    if (conflicts.has(path)) {
      const reviewed = await patch(run, shared, head, [path]);
      const actual = await patch(run, base, result, [path]);
      const lines = await changedLines(run, [base, result], [path]);
      if (
        patchKey(reviewed) === patchKey(actual) &&
        onlyAdds(lines) &&
        !/^new file mode /m.test(actual)
      ) {
        continue;
      }
    }
    altered.push(path);
  }
  return altered;
}

/** Whether one commit is a plain application of another.
 * @param {Run} run - Protected Git
 * @param {string} original - Reviewed commit
 * @param {string} replayed - Its copy
 * @param {string} [below] - Commit it was applied to. If that is also the copy, the original must change nothing there */
export async function sameCommit(
  run,
  original,
  replayed,
  below = `${replayed}^`
) {
  const landing = { base: below, head: original, result: replayed };
  const shared = `${original}^`;
  const merged = await mergeTree(run, landing.base, [
    `--merge-base=${shared}`,
    landing.base,
    original,
  ]);
  const altered = await alteredPaths(run, landing, { shared, merged });
  return !altered.length;
}

/** The work can also hold its own copy of a target change, for example after a
 * squash or a cherry-pick. If the target took that change back, landing brings
 * it in again.
 * @param {Run} run - Protected Git
 * @param {Range & {result:string}} landing - Target, reviewed range and candidate
 * @param {Names} names - Known renames */
async function repeatedChanges(run, { base, head, fork, result }, names) {
  const lands = await changedPaths(run, base, result);
  /** Lines the work's own commits changed, or nothing after a binary change.
   * @param {string} path - File */
  const changedByWork = async path => {
    const all = names([path]);
    const range = [head, `^${base}`, `^${fork}`];
    const commits = await touching(run, range, all);
    /** @type {Set<string>} */
    const own = new Set();
    for (const sha of commits) {
      const lines = await changedLines(run, [`${sha}^`, sha], all);
      if (!lines) {
        return undefined;
      }
      lines.forEach(line => own.add(line));
    }
    return own;
  };
  /** @type {Set<string>} */
  const found = new Set();
  const range = [base, `^${head}`, `^${fork}`];
  const later = await touching(run, range, names(lands));
  for (const sha of later) {
    const { undone } = await takenBack(run, sha, base);
    for (const path of lands.intersection(undone)) {
      const lines = undone.get(path);
      const own = await changedByWork(path);
      if (!own || !lines || lines.every(line => own.has(line))) {
        found.add(path);
      }
    }
  }
  return found;
}

/** @param {string[]} later - What the target changed in a file
 * @param {string[]} repair - What a repair changed after that
 * @returns {boolean} Whether the repair brings back a line the target removed */
function restoresLine(later, repair) {
  const before = tally(later);
  return [...tally(repair)].some(([text, { added, removed }]) => {
    const sum = before.get(text) ?? { added: 0, removed: 0 };
    return added > removed && sum.removed > sum.added;
  });
}

/** What a candidate changes beyond Git's merge of the reviewed change. It must
 * neither drop nor restore a change whose author is in doubt.
 * @param {Run} run - Protected Git
 * @param {Range & {result:string,repaired?:boolean|string[]}} landing - Target, reviewed range, candidate and whether another review covers what a repair changed, or which files it changed
 * @returns {Promise<Prepared & {altered:string[]}>} Also the files a repair changed. The caller must have the unseen files reviewed */
export async function inspectReverts(run, landing) {
  const { base, fork, repaired = false } = landing;
  const expected = await prepareLanding(run, landing);
  const { shared, names } = expected;
  const altered = await alteredPaths(run, landing, expected);
  const other = Array.isArray(repaired)
    ? altered.filter(path => !repaired.includes(path))
    : altered;
  if (other.length && repaired !== true) {
    throw conflict(
      `Candidate differs from the reviewed change in ${named(other)}`
    );
  }
  const taken = await changedPaths(run, fork, shared);
  const doubtful = await repeatedChanges(run, landing, names);
  for (const path of altered) {
    for (const group of groups(path, names)) {
      if (group.isDisjointFrom(taken)) {
        continue;
      }
      // A repair works with text, so it cannot tell a line the target removed
      // from one the work still needs.
      const later = await changedLines(run, [shared, base], group);
      const repair = await changedLines(run, [base, landing.result], group);
      if (!later || !repair || restoresLine(later, repair)) {
        doubtful.add(path);
      }
    }
  }
  if (doubtful.size) {
    throw reverted(doubtful);
  }
  return { ...expected, altered };
}

/** The rule for every landing, checked where a candidate is built and again
 * right before the push. The candidate is Git's merge of the reviewed change,
 * and another review covers whatever the first one did not show.
 * @param {Run} run - Protected Git
 * @param {Parameters<typeof inspectReverts>[1]} landing - Target, reviewed range, candidate and repaired files */
export async function assertReverts(run, landing) {
  const { repaired = false } = landing;
  const { unseen } = await inspectReverts(run, landing);
  const hidden = Array.isArray(repaired)
    ? unseen.difference(new Set(repaired))
    : unseen;
  if (hidden.size && repaired !== true) {
    throw unreviewed(hidden);
  }
}
