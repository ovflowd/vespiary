import { ABSENT, NO_ATTRIBUTES } from './landing-diff.mjs';
import { changedPaths, mergeTree, record } from './shared-version.mjs';

/** @import {Run} from './conflict-hunks.mjs' */
/** @import {Changes,File} from './landing-diff.mjs' */

/** @param {(File|undefined)[]} files - One version of each file
 * @returns {string} Input for `git mktree`, which names each by its position */
const listing = files =>
  files
    .map(({ mode, blob } = { mode: ABSENT, blob: '' }, i) => {
      const type = mode === '160000' ? 'commit' : 'blob';
      return mode === ABSENT ? '' : `${mode} ${type} ${blob}\t${i}\n`;
    })
    .join('');

/** Merge files that both sides changed, each only with itself. Git before 2.50
 * ignores `-X no-renames` here, so it gets nothing but files that both sides
 * still have: without a deletion there is no rename to find.
 * @param {Run} run - Protected Git
 * @param {{reviewed:Changes,target:Changes,landing:Changes}} changed - Files that differ between the versions
 * @param {Iterable<string>} paths - Files that both sides changed
 * @returns {Promise<Set<string>>} The ones in conflict, or that land otherwise */
export async function unlikeByPath(run, changed, paths) {
  /** @type {Set<string>} */
  const found = new Set();
  /** @type {{path:string,versions:(File|undefined)[]}[]} */
  const merges = [];
  for (const path of paths) {
    const reviewed = changed.reviewed.get(path);
    const target = changed.target.get(path);
    const lands = changed.landing.get(path) ?? target;
    const sides = [target?.after, reviewed?.after];
    const gone = sides.filter(file => file?.mode === ABSENT).length;
    if (!gone) {
      const versions = [reviewed?.before, lands?.after, ...sides];
      merges.push({ path, versions });
    } else if (gone === 1 || lands?.after.mode !== ABSENT) {
      found.add(path);
    }
  }
  if (!merges.length) {
    return found;
  }
  const lists = [0, 1, 2, 3].map(n => listing(merges.map(m => m.versions[n])));
  const out = await run(['mktree', '--missing', '--batch'], lists.join('\n'));
  const [before, result, ...sides] = out.trim().split('\n');
  const commits = [];
  for (const tree of [before, ...sides]) {
    const commit = await record(run, tree);
    commits.push(commit);
  }
  const [fork, base, head] = commits;
  const range = [`--merge-base=${fork}`, base, head];
  const merged = await mergeTree(run, NO_ATTRIBUTES, range);
  const differing = await changedPaths(run, merged.tree, result);
  for (const name of differing.union(merged.conflicts)) {
    // Git adds `~` and a commit to the name if the two sides differ in type.
    found.add(merges[Number.parseInt(name, 10)].path);
  }
  return found;
}
