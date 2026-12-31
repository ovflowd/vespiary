import { MergeConflictError } from './git.mjs';

/** @import {Run} from './conflict-hunks.mjs' */
/** @typedef {{base:string,head:string,fork:string}} Range - Target, reviewed head and start of the review */
/** @typedef {{tree:string,conflicts:Set<string>}} Merged - Git's result and the paths it could not merge */

/** What a merge of the queue takes from nobody's settings. The daemon's user can
 * have an attributes file of its own with merge drivers, let Git convert files
 * while it merges, or have it leave a new file in a directory the target
 * renamed, and then two nodes merge the same change differently. The
 * attributes of the target still count. */
const SAME_MERGE = [
  'merge.renormalize=false',
  'merge.directoryRenames=conflict',
  'merge.default=text',
  'core.attributesFile=/dev/null',
];

/** @param {string} out - Git output separated by NUL
 * @returns {string[]} Its fields */
const fields = out => out.split('\0').filter(Boolean);

/** Merge without touching the checkout, and keep the result of a conflict.
 * @param {Run} run - Protected Git
 * @param {string} target - Commit whose merge attributes apply, because a bare
 * repository has no checkout to read them from
 * @param {string[]} args - Options and the two sides
 * @param {(entries:string[])=>void} [inspect] - Inspect unmerged stages before replay
 * @returns {Promise<Merged>} Merged content */
export async function mergeTree(run, target, args, inspect) {
  try {
    const out = await run([
      ...SAME_MERGE.flatMap(pair => ['-c', pair]),
      `--attr-source=${target}`,
      'merge-tree',
      '--write-tree',
      ...(inspect ? [] : ['--name-only']),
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
    const { entries, tree } = error;
    if (inspect) {
      inspect(entries);
      return {
        tree,
        conflicts: new Set(
          entries.map(entry => entry.slice(entry.indexOf('\t') + 1))
        ),
      };
    }
    return { tree, conflicts: new Set(entries) };
  }
}

/** @param {Run} run - Protected Git
 * @param {string} from - Commit or tree
 * @param {string} to - Commit or tree
 * @returns {Promise<Set<string>>} Paths whose content or mode differs */
export async function changedPaths(run, from, to) {
  if (from === to) {
    return new Set();
  }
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
 * @param {string} tree - Content
 * @param {string[]} [parents] - Commits below it
 * @returns {Promise<string>} A commit that never reaches a branch */
export async function record(run, tree, parents = []) {
  const commit = await run([
    '-c',
    'user.name=Vespiary',
    '-c',
    'user.email=vespiary@localhost',
    'commit-tree',
    tree,
    ...parents.flatMap(parent => ['-p', parent]),
    '-m',
    'Shared version',
  ]);
  return commit.trim();
}

/** The last version both sides know: the start of the review plus everything
 * the work has in common with the target. Merging from here never undoes what
 * the target did later.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<string>} A commit. Where its own parts disagree it holds conflict markers, which no landing can match */
export async function sharedVersion(run, { base, head, fork }) {
  const found = await run(['merge-base', '--all', base, head]);
  const bases = found.trim().split('\n');
  if (bases.length === 1 && bases[0] === fork) {
    return fork;
  }
  const list = await run(['merge-base', '--independent', fork, ...bases]);
  const tips = list.trim().split('\n');
  const [first = fork, ...others] = tips.filter(tip => tip !== fork);
  let shared = first;
  /** @param {string[]} args - Options and the two versions */
  const join = async (...args) => {
    const { tree } = await mergeTree(run, base, args);
    shared = await record(run, tree, args.slice(-2));
  };
  for (const other of others) {
    await join(shared, other);
  }
  if (first !== fork && tips.includes(fork)) {
    // The target never contained this start, for example after a squash of it
    // landed. Where the two disagree, only the target's side is shared.
    await join('-X', 'theirs', fork, shared);
  }
  return shared;
}

/** Files the work changed itself. In all others it only holds what the target
 * had when the work last merged it.
 * @param {Run} run - Protected Git
 * @param {Range} range - Target and reviewed range
 * @param {string} shared - Last version both sides know
 * @returns {Promise<Set<string>|undefined>} Unknown if the target contains commits of the work, because they look like its own */
export async function ownPaths(run, { base, head, fork }, shared) {
  const line = ['rev-list', '--first-parent', head, `^${fork}`];
  const all = await run(line);
  const unlanded = await run([...line, `^${base}`]);
  if (all !== unlanded) {
    return;
  }
  const out = await run([
    'log',
    '-c',
    '-z',
    '--no-show-signature',
    '--format=',
    '--name-only',
    '--no-renames',
    head,
    `^${fork}`,
    `^${base}`,
  ]);
  const edited = await changedPaths(run, shared, head);
  return edited.union(new Set(fields(out)));
}
