import { PermanentJobError } from './errors.mjs';

/** Commands that look for commits in the repository of a submodule, if both
 * sides moved it. */
export const MERGES = new Set(['merge-tree', 'cherry-pick']);

/** @typedef {(args: string[]) => Promise<string>} Run */

/** What a merge compares.
 * @param {Run} run - Git in the checkout
 * @param {string} command - A merge
 * @param {string[]} args - All arguments of git
 * @returns {Promise<{bases:string[],sides:string[]}>} Commits or trees */
const versions = async (run, command, args) => {
  const last = String(args.at(-1));
  if (command === 'cherry-pick') {
    return { bases: [`${last}^`], sides: ['HEAD', last] };
  }
  const sides = args.slice(-2);
  const given = args.find(arg => arg.startsWith('--merge-base='));
  if (given) {
    return { bases: [given.slice('--merge-base='.length)], sides };
  }
  const found = await run(['merge-base', '--all', ...sides]);
  return { bases: found.trim().split('\n'), sides };
};

/** Which submodules differ between two versions.
 * @param {Run} run - Git in the checkout
 * @param {string} from - Commit or tree
 * @param {string} to - Commit or tree
 * @returns {Promise<Map<string,string>>} Paths, and the commits there now */
const moves = async (run, from, to) => {
  // A `.gitmodules` file could hide them.
  const all = ['--no-renames', '--ignore-submodules=none', '--no-abbrev'];
  const out = await run(['diff-tree', '-r', '-z', '--raw', ...all, from, to]);
  const fields = out.split('\0');
  const found = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, after, , id] = fields[i].split(' ');
    // One that a side removed, renamed or replaced is never merged.
    if (after === '160000') {
      found.set(fields[i + 1], id);
    }
  }
  return found;
};

/** Git before 2.45 cannot merge a submodule that both sides moved without
 * working in its repository, so such a merge is refused.
 * @param {Run} run - Git in the checkout
 * @param {string} command - A merge
 * @param {string[]} args - All arguments of git
 * @throws {PermanentJobError} If they did */
export async function refuseMovedTwice(run, command, args) {
  const version = await run(['version']);
  const [major, minor] = version.replace(/^\D*/, '').split('.').map(Number);
  if (major > 2 || minor >= 45) {
    return;
  }
  const { bases, sides } = await versions(run, command, args);
  const [base, ...others] = bases;
  const twice = new Set();
  // Git first merges several bases with each other.
  for (const other of others) {
    const moved = await moves(run, base, other);
    for (const path of moved.keys()) {
      twice.add(path);
    }
  }
  const ours = await moves(run, base, sides[0]);
  const theirs = await moves(run, base, sides[1]);
  for (const [path, now] of ours) {
    if (theirs.has(path) && theirs.get(path) !== now) {
      twice.add(path);
    }
  }
  if (twice.size) {
    throw new PermanentJobError(
      `Both sides moved the submodule ${[...twice].join(', ')}. Vespiary needs Git 2.45 or newer on this node to merge that. Update Git, or put the submodule on the same commit on both sides, then retry the job.`
    );
  }
}
