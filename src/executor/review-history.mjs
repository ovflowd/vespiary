/**
 * What a review of files from a server reads with Git. Jobs get no access to
 * the project's snapshot repository, which holds every earlier state of the
 * files. The review has a small repository of its own instead: the reviewed
 * commit, the one it is compared with, what is between them, and the agent
 * instructions of the last pull.
 */
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { SOURCE_BRANCH } from '#sources/constants.mjs';
import { readSnapshotState } from '#sources/snapshot.mjs';

import { resolveCommit } from './branches.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { objectId } from './merge-work.mjs';
import { removeTree } from './remove-tree.mjs';
import { parentReview } from './review-export.mjs';
import { trustedInstructions } from './review-instructions.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { Workspace, WorkspaceContext } from './types.d.ts' */

/** What the name of an unfinished one begins with. */
const DRAFT = 'history-';

/** Files as the server has them. Unlike in the snapshot repository, Git shows
 * what changed in a text. */
const ATTRIBUTES = '* -text -filter -ident -working-tree-encoding\n';

/**
 * @param {string} commit - A commit of the repository
 * @returns {string} The settings Git needs to read it
 */
const settingsFor = commit =>
  commit.length === 64
    ? '[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tobjectFormat = sha256\n'
    : '[core]\n\trepositoryformatversion = 0\n\tbare = false\n';

/**
 * @param {Pick<Job, 'kind' | 'mode'>} job - A job
 * @returns {boolean} Whether it reads history, and changes none
 */
export const readsHistory = ({ kind, mode }) =>
  kind === 'review' && mode === 'ro';

/**
 * @param {string} dir - A job's folder
 * @returns {string} Its review's repository
 */
const historyOf = dir => join(dir, 'history.git');

/**
 * Where the history of a review begins: at the commit it is compared with, which
 * is the recorded one, else the snapshot its work started from.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The snapshot repository
 * @param {Job} job - The review
 * @param {string} head - The reviewed commit
 * @returns {Promise<string[]>} The oldest commits it gets
 */
const beginnings = async (context, repoDir, job, head) => {
  const recorded = job.metadata?.reviewBase;
  const pinned = objectId.test(recorded);
  const base = await resolveCommit(
    context,
    repoDir,
    pinned ? recorded : `refs/heads/${SOURCE_BRANCH}`
  );
  if (!base) {
    return [head];
  }
  const found = await context.probe(
    ['merge-base', base, head],
    context.at(repoDir)
  );
  const shared = found?.trim();
  if (pinned) {
    return shared === base ? [base] : [base, head];
  }

  return [shared || head];
};

/**
 * Lets jobs read a repository of the daemon's, and nothing more.
 *
 * @param {string} dir - One of its folders
 * @returns {Promise<void>}
 */
const openToReaders = async dir => {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await openToReaders(path);
    } else {
      await chmodNoFollow(path, 0o440);
    }
  }
  await chmodNoFollow(dir, 0o750);
};

/**
 * Moves a finished repository, also to another file system.
 *
 * @param {string} from - Where it was made
 * @param {string} to - A name in a folder of the daemon's
 * @returns {Promise<void>}
 */
const move = async (from, to) => {
  try {
    await rename(from, to);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EXDEV') {
      throw error;
    }
    // Closed to the job, whose folder this is in, until the copy is finished.
    const closed = await mkdtemp(join(dirname(to), DRAFT));
    try {
      const copy = join(closed, basename(to));
      await cp(from, copy, { recursive: true });
      await rename(copy, to);
    } finally {
      await removeTree(closed);
    }
  }
};

/**
 * Removes what attempts that were cut off had begun.
 *
 * @param {string} dir - The folder it is in
 * @returns {Promise<void>}
 */
const clearDrafts = async dir => {
  const names = await readdir(dir);
  for (const name of names.filter(entry => entry.startsWith(DRAFT))) {
    await removeTree(join(dir, name));
  }
};

/**
 * Gives a review its repository and points its checkout there. The daemon's own
 * Git never reads that pointer: it names the snapshot repository itself.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The review
 * @param {Workspace & { repoDir: string, commonDir: string, gitDir: string, baseCommit: string }} workspace
 * - Its checkout
 * @returns {Promise<void>}
 */
export const shareHistory = async (context, job, workspace) => {
  const { root, repoDir, commonDir, gitDir, baseCommit: head } = workspace;
  const { dir } = context.paths.job(job.id);
  await clearDrafts(commonDir);
  await clearDrafts(dir);

  if (parentReview(job)) {
    // Those of the last pull, which neither commit has to contain.
    const state = await readSnapshotState(context.paths.home, job.projectId);
    workspace.instructions = await trustedInstructions(
      workspace,
      { defaultBranch: null, snapshot: state?.commit },
      context.env
    );
  }
  const oldest = await beginnings(context, repoDir, job, head);
  // Jobs do not get into the snapshot repository.
  const draft = await mkdtemp(join(commonDir, DRAFT));
  try {
    const packs = join(draft, 'objects', 'pack');
    await mkdir(packs, { recursive: true });
    await mkdir(join(draft, 'refs', 'heads'), { recursive: true });
    await mkdir(join(draft, 'info'));
    // Looking for similar files takes long with large ones, and the copy is
    // gone after the review.
    await context.run(
      ['pack-objects', '--quiet', '--revs', '--window=0', join(packs, 'pack')],
      {
        ...context.at(repoDir, GIT_TIMEOUTS.worktreeAdd),
        input: [
          ...oldest.map(id => `--shallow ${id}`),
          head,
          ...oldest,
          ...(workspace.instructions ?? []).map(({ id }) => id),
          '',
        ].join('\n'),
      }
    );
    await writeFile(join(draft, 'config'), settingsFor(head));
    await writeFile(join(draft, 'HEAD'), `${head}\n`);
    await writeFile(join(draft, 'shallow'), `${oldest.join('\n')}\n`);
    await writeFile(join(draft, 'info', 'attributes'), ATTRIBUTES);
    // Without it, Git would take every file for a deleted one.
    await cp(join(gitDir, 'index'), join(draft, 'index'));
    await openToReaders(draft);

    const history = historyOf(dir);
    await removeTree(history);
    await move(draft, history);
    const pointer = join(root, '.git');
    await writeFileAtomic(pointer, `gitdir: ${history}\n`, { mode: 0o640 });
    await chmodNoFollow(pointer, 0o640);
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
};

/**
 * Removes a review's repository.
 *
 * @param {string} dir - The job's folder
 * @returns {Promise<void>}
 */
export const removeHistory = async dir => {
  await removeTree(historyOf(dir));
  await clearDrafts(dir);
};
