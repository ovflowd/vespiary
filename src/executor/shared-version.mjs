import { MergeConflictError } from './git.mjs';

/** @import {Run} from './conflict-hunks.mjs' */
/** @typedef {{base:string,head:string,fork:string}} Range - Target, reviewed head and start of the review */
/** @typedef {{tree:string,conflicts:Set<string>}} Merged - Git's result and the paths it could not merge */

/** @param {string} out - Git output separated by NUL
 * @returns {string[]} Its fields */
const fields = out => out.split('\0').filter(Boolean);

/** Merge without touching the checkout, and keep the result of a conflict.
 * @param {Run} run - Protected Git
 * @param {string} target - Commit whose merge attributes apply, because a bare
 * repository has no checkout to read them from
 * @param {string[]} args - Options and the two sides
 * @returns {Promise<Merged>} Merged content */
export async function mergeTree(run, target, args) {
  try {
    const out = await run([
      `--attr-source=${target}`,
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      ...args,
    ]);
    const [tree] = fields(out);
    return { tree, conflicts: new Set() };
  } catch (error) {
    if (!(error instanceof MergeConflictError)) {
      throw error;
    }
    return { tree: error.tree, conflicts: new Set(error.entries) };
  }
}

/** @param {Run} run - Protected Git
 * @param {string} from - Commit or tree
 * @param {string} to - Commit or tree
 * @returns {Promise<Set<string>>} Paths whose content or mode differs */
export async function changedPaths(run, from, to) {
  const out = await run([
    'diff-tree',
    '-r',
    '-z',
    '--name-only',
    '--no-renames',
    from,
    to,
  ]);
  return new Set(fields(out));
}

/** @param {Run} run - Protected Git
 * @param {string[]} args - Command and revisions
 * @returns {Promise<[string,string][]>} Old and new names of the files they rename */
async function renamed(run, [command, ...args]) {
  const out = await run([
    command,
    '-z',
    '-M',
    '-l7000',
    '--diff-filter=R',
    '--name-status',
    ...args,
  ]);
  const rows = fields(out);
  return Array.from({ length: rows.length / 3 }, (_, i) => [
    rows[i * 3 + 1],
    rows[i * 3 + 2],
  ]);
}

/** Git's merge applies a change to the new name of a renamed file.
 * @param {Run} run - Protected Git
 * @param {string} from - Commit
 * @param {string} to - Commit
 * @returns {Promise<Map<string,string>>} New name by old name */
export async function renames(run, from, to) {
  const pairs = await renamed(run, ['diff-tree', '-r', from, to]);
  return new Map(pairs);
}

/** @param {Run} run - Protected Git
 * @param {Range & {shared:string}} range - Target, reviewed range and version both sides know
 * @returns {Promise<(paths:Iterable<string>)=>Set<string>>} Adds every other name of the files on either side */
export async function fileNames(run, { base, head, fork, shared }) {
  const history = await renamed(run, [
    'log',
    '--no-show-signature',
    '--format=',
    '--max-parents=1',
    base,
    head,
    `^${fork}`,
  ]);
  const pairs = [...history];
  // A file can also move in two commits, or in a merge.
  for (const [from, to] of [
    [fork, shared],
    [shared, base],
    [shared, head],
  ]) {
    const moved = await renames(run, from, to);
    pairs.push(...moved);
  }
  return paths => {
    const names = new Set(paths);
    let size;
    do {
      ({ size } = names);
      for (const pair of pairs) {
        if (pair.some(name => names.has(name))) {
          pair.forEach(name => names.add(name));
        }
      }
    } while (names.size > size);
    return names;
  };
}

/** The last version both sides know: the start of the review plus everything
 * the work has in common with the target. Merging from here never undoes what
 * the target did later.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<{shared:string,unclear:Set<string>}>} A commit, and the paths on which its own parts disagree */
export async function sharedVersion(run, { base, head, fork }) {
  const found = await run(['merge-base', '--all', base, head]);
  const list = await run([
    'merge-base',
    '--independent',
    fork,
    ...found.trim().split('\n'),
  ]);
  const tips = list.trim().split('\n');
  const [first = fork, ...others] = tips.filter(tip => tip !== fork);
  let shared = first;
  /** @type {Set<string>} */
  let unclear = new Set();
  /** @param {string[]} args - Options and the two versions */
  const join = async (...args) => {
    const { tree, conflicts } = await mergeTree(run, base, args);
    unclear = unclear.union(conflicts);
    const commit = await run([
      '-c',
      'user.name=Vespiary',
      '-c',
      'user.email=vespiary@localhost',
      'commit-tree',
      tree,
      ...args.slice(-2).flatMap(parent => ['-p', parent]),
      '-m',
      'Shared version',
    ]);
    shared = commit.trim();
  };
  for (const other of others) {
    await join(shared, other);
  }
  if (first !== fork && tips.includes(fork)) {
    // The target never contained this start, for example after a squash of it
    // landed. Where the two disagree, only the target's side is shared.
    await join('-X', 'theirs', fork, shared);
  }
  return { shared, unclear };
}
