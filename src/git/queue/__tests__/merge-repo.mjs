import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git } from '#executor/git.mjs';

const REMOTE = 'remote.git';
const CHECKOUT = 'checkout';

/** Upkeep in the background could still write while the folders are copied. */
const NO_UPKEEP = ['-c', 'maintenance.auto=false'];

/**
 * @param {string} home - Scratch directory
 * @param {string} cwd - Where Git runs
 * @returns {(...args: string[]) => Promise<string>} Git as the owner of the remote
 */
const runner =
  (home, cwd) =>
  /**
   * @param {string[]} args - Git arguments
   * @returns {Promise<string>}
   */
  async (...args) => {
    const out = await git(args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        // Signing writes temporary files, and /tmp can be read-only.
        TMPDIR: home,
        // The competing commit contains 401, which can look like an HTTP error.
        GIT_AUTHOR_DATE: '1700000044 +0000',
        GIT_COMMITTER_DATE: '1700000044 +0000',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 't@example.org',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 't@example.org',
      },
    });
    return out.trim();
  };

/** @param {string} home - Scratch directory
 * @returns {string} Address of its remote */
const sourceIn = home => `file://${join(home, REMOTE)}`;

/**
 * Builds the three commits every test starts from, and a clone of them.
 *
 * @returns {Promise<{ from: string; head: string; base: string; moved: string; }>}
 * The folder of both, which goes with the temporary folder of the test process
 */
const prepare = async () => {
  const from = await mkdtemp(join(tmpdir(), 'queue-repository-'));
  const remote = join(from, REMOTE);
  const outside = runner(from, from);
  const run = runner(from, remote);
  await outside('init', '--bare', '-b', 'main', remote);
  const tree = await run('hash-object', '-t', 'tree', '-w', '/dev/null');
  const base = await run('commit-tree', tree, '-m', 'base');
  const head = await run('commit-tree', tree, '-p', base, '-m', 'integration');
  const moved = await run('commit-tree', tree, '-p', base, '-m', 'other');
  await run('update-ref', 'refs/heads/main', base);
  await run('update-ref', 'refs/heads/topic', head);
  const checkout = join(from, CHECKOUT);
  await outside(...NO_UPKEEP, 'clone', '-q', sourceIn(from), checkout);
  return { from, head, base, moved };
};

/** @type {ReturnType<typeof prepare>|undefined} */
let prepared;

/**
 * A remote of the test's own. It is copied, which takes no process, while
 * building one takes a dozen.
 *
 * @param {string} home - Scratch directory
 * @returns {Promise<{ source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; }>}
 */
export async function repository(home) {
  prepared ??= prepare();
  const { from, ...commits } = await prepared;
  const remote = join(home, REMOTE);
  await cp(join(from, REMOTE), remote, { recursive: true });
  return { source: sourceIn(home), run: runner(home, remote), ...commits };
}

/**
 * A clone of the remote that `repository` made there, copied as well.
 *
 * @param {string} home - Scratch directory with a remote nobody changed yet
 * @returns {Promise<string>} The checkout
 */
export async function checkoutOf(home) {
  prepared ??= prepare();
  const { from } = await prepared;
  const root = join(home, CHECKOUT);
  await cp(join(from, CHECKOUT), root, { recursive: true });
  const config = join(root, '.git', 'config');
  const text = await readFile(config, 'utf8');
  await writeFile(config, text.replace(sourceIn(from), sourceIn(home)));
  return root;
}

/**
 * @param {string} file - Where Git keeps a ref
 * @returns {Promise<string>} What it holds, or nothing without that file
 */
const readRef = async file => {
  try {
    const text = await readFile(file, 'utf8');
    return text.trim();
  } catch {
    return '';
  }
};

/**
 * What `rev-parse` answers for a ref. Git keeps that in a file unless it packed
 * the refs or stores them as a table, so most of the time this takes no process.
 *
 * @param {string} gitDir - The Git folder
 * @param {string} ref - `HEAD`, or a branch such as `refs/heads/main`
 * @param {(...args: string[]) => Promise<string>} run - Git in that repository
 * @returns {Promise<string>} The commit
 */
export const commitAt = async (gitDir, ref, run) => {
  let text = await readRef(join(gitDir, ref));
  const [, branch] = /^ref: (refs\/\S+)$/.exec(text) ?? [];
  if (branch) {
    text = await readRef(join(gitDir, branch));
  }
  return /^[a-f0-9]{40}$/.test(text) ? text : run('rev-parse', '--verify', ref);
};

/**
 * @param {string} home - Scratch directory with a remote
 * @param {(...args: string[]) => Promise<string>} run - Git in that remote
 * @returns {Promise<string>} The commit its target branch holds
 */
export const targetOf = (home, run) =>
  commitAt(join(home, REMOTE), 'refs/heads/main', run);
