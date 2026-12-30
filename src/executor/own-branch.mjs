/**
 * Which branch takes the work of a job. The HEAD of its checkout names one, but
 * the job can write any name in there.
 */
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';

import { pathForHand } from './git-jail/fixed.mjs';
import { gitConflict } from './git-said.mjs';

/** @import { Stats } from 'node:fs' */
/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Workspace } from './types.d.ts' */

const HEADS = 'refs/heads/';

/**
 * The branch of a checkout that a job had before. A name in its HEAD only counts
 * if the daemon gave it to the job.
 *
 * @param {Pick<Job, 'id' | 'branch'>} job - The job, with the branch of its last
 * attempt
 * @param {string | null} named - The branch in HEAD, or null for none
 * @returns {string | null} The job's branch, or null for a checkout on none
 */
export const retainedBranch = ({ id, branch }, named) => {
  const own = [
    `${DEFAULT_BRANCH_PREFIX}${id}`,
    `${FALLBACK_BRANCH_PREFIX}${id}`,
  ];
  return named === null || named === branch || own.includes(named)
    ? named
    : (branch ?? own[0]);
};

/**
 * Whether jobs can change every name in a folder. They run in the main group of
 * this process: what only another of its groups can write is closed to them.
 *
 * @param {Stats | null} folder - The folder
 * @returns {boolean} True without the sticky bit
 */
const isShared = folder =>
  folder !== null &&
  (folder.mode & 0o1000) === 0 &&
  ((folder.mode & 0o002) !== 0 ||
    ((folder.mode & 0o020) !== 0 && folder.gid === process.getgid?.()));

/**
 * @param {string} text - A name or a path that a job can have chosen
 * @returns {string} The same for a message, in quotes if it needs them
 */
const shown = text => pathForHand(text).shown;

/**
 * Looks at the folders on the way to a branch. Jobs cannot open one that is
 * closed. The config, which is closed to them too, says where the branches are.
 *
 * @param {string} common - The shared Git folder
 * @param {string} ref - The branch's full name
 * @returns {Promise<{ link: string | null, open: boolean, shared: boolean, tables: boolean }>}
 * The first link, which leads elsewhere, whether jobs can change the branch
 * themselves, whether they can change all branches, and whether those are in
 * reftables
 */
const wayTo = async (common, ref) => {
  if (!ref.startsWith(HEADS)) {
    return { link: null, open: false, shared: false, tables: false };
  }
  const config = await readTextFile(join(common, 'config'));
  const tables = /^\s*refstorage\s*=\s*reftable\s*$/im.test(config ?? '');
  const names = tables ? [] : ref.slice(HEADS.length).split('/').slice(0, -1);
  // Without the slash at its end, which would lead through a link.
  let dir = join(common, tables ? 'reftable' : HEADS.slice(0, -1));
  const folders = [];
  let link = null;
  for (const name of ['', ...names]) {
    dir = join(dir, name);
    const info = await lstatOrNull(dir);
    folders.push(info);
    link ??= info?.isSymbolicLink() ? dir : null;
  }
  const shared = isShared(folders[0]);
  // Whatever is in a shared folder, jobs can exchange for a link to a closed one.
  // So if not all is shared, only the folder of the branch itself can be.
  const own = folders.findIndex(isShared) === folders.length - 1;
  return { link, open: !link && (shared || own), shared, tables };
};

/**
 * @typedef {object} Checkout
 * @property {string} common - The shared Git folder
 * @property {string} root - Its folder
 * @property {string} ref - What its HEAD names
 * @property {string} branch - The job's branch, as the daemon knows it
 */

/**
 * Why the branch that a checkout is on takes no commit of its job: jobs cannot
 * change it, a link leads to it, or another checkout has it, as for `git switch`.
 *
 * @param {Checkout} checkout - The job's checkout
 * @param {() => Promise<CommandResult>} list - Runs `git worktree list` with
 * `--porcelain -z`
 * @returns {Promise<string | null>} Null if it takes one
 */
const whyNot = async ({ common, root, ref, branch }, list) => {
  const { link, open } = await wayTo(common, ref);
  if (link) {
    return 'a link is on the way to it';
  }
  if (ref === `${HEADS}${branch}`) {
    return null;
  }
  if (!open) {
    return 'jobs cannot change it';
  }
  const { code, stdout, stderr } = await list();
  if (code !== 0) {
    throw gitConflict('could not list all checkouts', stderr);
  }
  const other = stdout
    .split('\0\0')
    .map(lines => lines.split('\0'))
    .find(
      lines =>
        lines.includes(`branch ${ref}`) && lines[0] !== `worktree ${root}`
    );
  return other
    ? `it is checked out in ${shown(other[0].replace(/^worktree /, ''))}`
    : null;
};

/** What to do where a job's own branch cannot take its work any more. */
const AS_NEW = 'Queue the job again as a new one';

/**
 * Refuses the branch that a job left its checkout on. The message names no command
 * for the checkout: a job can have changed what Git runs there, and where a path
 * leads.
 *
 * @param {Checkout} checkout - The job's checkout
 * @param {() => Promise<CommandResult>} list - Runs `git worktree list` with
 * `--porcelain -z`
 * @returns {Promise<{ error: Error, back: boolean } | null>} Null for a branch that
 * takes the work. Else what to say, and whether the checkout can go back to the
 * job's own branch
 */
export const refusedBranch = async (checkout, list) => {
  const why = await whyNot(checkout, list);
  if (why === null) {
    return null;
  }
  const { common, ref, branch } = checkout;
  const { link, shared, tables } = await wayTo(common, `${HEADS}${branch}`);
  if (link) {
    const said = `${shown(link)} is a link on the way to ${shown(branch)}, the branch of the job. A job can have made it`;
    // Where jobs can change all branches, the next one would meet it too. No word
    // of removing it comes without the time, as a job's error is also shown cut
    // short.
    const first =
      shared && pathForHand(link).plain
        ? ' While no job runs, the owner must remove that link.'
        : '';
    return { error: conflict(`${said}.${first} ${AS_NEW}`), back: false };
  }
  const left = `the job left its checkout on the branch ${shown(ref.replace(HEADS, ''))}, but ${why}`;
  return tables
    ? { error: conflict(`${left}. ${AS_NEW}`), back: false }
    : {
        error: conflict(
          `${left}. Retry the job: it then goes on on its own branch, ${shown(branch)}`
        ),
        back: true,
      };
};

/**
 * Refuses a commit to a branch that does not take it.
 *
 * @param {Checkout} checkout - The job's checkout
 * @param {() => Promise<CommandResult>} list - Runs `git worktree list` with
 * `--porcelain -z`
 * @returns {Promise<void>}
 */
export const assertMayMove = async (checkout, list) => {
  const refused = await refusedBranch(checkout, list);
  if (refused) {
    throw refused.error;
  }
};

/**
 * How the daemon moves what a checkout is on. A job can change its HEAD at any
 * time, so the name is read once, and only that ref is written: never through a
 * name, and only from a known commit.
 *
 * @param {(args: string[]) => Promise<string>} run - Git in the checkout
 * @param {Pick<Workspace, 'commonDir' | 'root' | 'branch'>} workspace - The
 * job's checkout
 * @param {boolean} isolated - Whether its job has a user of its own
 * @returns {Promise<(to: string, from?: string) => Promise<void>>} Moves it, by
 * default from where it is now
 */
export const refMover = async (run, { commonDir, root, branch }, isolated) => {
  // Git names nothing for `HEAD` if it takes the name for ambiguous.
  const named = await run([
    '-c',
    'core.warnAmbiguousRefs=false',
    'rev-parse',
    '--symbolic-full-name',
    'HEAD',
  ]);
  // `HEAD` itself for a checkout on no branch.
  const ref = named.trim();
  /** @returns {Promise<CommandResult>} All checkouts */
  const list = async () => {
    const stdout = await run(['worktree', 'list', '--porcelain', '-z']);
    return { code: 0, stdout, stderr: '' };
  };

  return async (to, from) => {
    let old = from;
    if (!old) {
      const now = await run(['rev-parse', ref]);
      old = now.trim();
    }
    if (to === old) {
      return;
    }
    if (isolated && ref !== 'HEAD') {
      const checkout = {
        common: String(commonDir),
        root,
        ref,
        branch: String(branch),
      };
      await assertMayMove(checkout, list);
    }
    await run(['update-ref', '--no-deref', ref, to, old]);
  };
};

/**
 * Does what `git reset` does, which also writes ORIG_HEAD and HEAD's branch
 * through whatever a job made them name. See `refMover`.
 *
 * @param {(args: string[]) => Promise<string>} run - Git in the checkout
 * @param {Pick<Workspace, 'commonDir' | 'root' | 'branch'>} workspace - The
 * job's checkout
 * @param {boolean} isolated - Whether its job has a user of its own
 * @returns {(to: string, mode?: 'hard' | 'mixed' | 'soft') => Promise<void>} The
 * reset
 */
export const resetter =
  (run, workspace, isolated) =>
  async (to, mode = 'hard') => {
    // Read before the name: a value read later could be another checkout's.
    const before = await run(['rev-parse', 'HEAD']);
    const move = await refMover(run, workspace, isolated);
    if (mode !== 'soft') {
      const files = mode === 'hard' ? ['-u'] : [];
      await run(['read-tree', '--reset', ...files, to]);
    }
    await move(to, before.trim());
  };
