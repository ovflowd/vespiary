/**
 * What a review reads with Git, the reviewer and the daemon for it: a
 * repository of its own, in which every object id was computed from its
 * content. The project's repository, which jobs can write, only feeds it. It
 * has the reviewed commit, the ones it is compared with and all before them.
 * A review of files from a server gets nothing before the compared one, as
 * jobs get no access to the earlier states of the files.
 */
import { mkdir, mkdtemp, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isNotFound, pathExists } from '#core/file-entry.mjs';
import { isFileProject } from '#services/projects.mjs';
import { SOURCE_BRANCH } from '#sources/constants.mjs';
import { readSnapshotState } from '#sources/snapshot.mjs';

import { mergeBases, resolveCommit } from './branches.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { cutMessage, cuts, strayCut } from './history-cuts.mjs';
import { objectId } from './merge-work.mjs';
import { fetchObjects } from './origin-fetch.mjs';
import { removeTree } from './remove-tree.mjs';
import { currentTarget } from './review-base.mjs';
import { checkOutAgain, writeRefs } from './review-checkout.mjs';
import { parentReview } from './review-export.mjs';
import { trustedInstructions } from './review-instructions.mjs';
import { pointCheckout, reviewPaths } from './review-view.mjs';
import {
  complete,
  DRAFT,
  inCopy,
  initRepo,
  lacking,
  ownEnv,
  withSource,
} from './verified-repo.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { InstructionFile, Workspace, WorkspaceContext } from './types.d.ts' */
/** @import { Copy, Source } from './verified-repo.mjs' */

/**
 * @typedef {object} ReviewRepository
 * @property {Workspace} view - The review's checkout, read through its own
 * repository
 * @property {(commits: string[]) => Promise<void>} add - Brings more commits
 * @property {() => Promise<void>} seal - Lets jobs read it, once the daemon
 * has written all it does
 */

/**
 * @typedef {object} Feed
 * @property {string} commonDir - The project's shared Git folder
 * @property {boolean} partial - Whether it lacks files of old commits
 * @property {((ids: string[]) => Promise<unknown>) | undefined} fetch - Gets
 * objects into it, if there is a way
 * @property {string[] | undefined} oldest - Where history ends, for a review of
 * files from a server
 * @property {string[]} whole - The commits whose history may end at a cut: the
 * target of one of the owner's folders, none where there is a host
 */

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
 * Where the history of a review of files begins: at the commit it is compared
 * with, which is the recorded one, else the snapshot its work started from.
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
 * @param {string} dir - A job's folder
 * @returns {Promise<string>} A new folder in it that only the daemon gets into
 */
const makeDraft = dir => mkdtemp(join(dir, DRAFT));

/**
 * Removes what attempts that were cut off had begun.
 *
 * @param {string} dir - The folder it is in
 * @returns {Promise<void>}
 */
const clearDrafts = async dir => {
  const names = await readdir(dir).catch(error => {
    if (isNotFound(error)) {
      return [];
    }
    throw error;
  });
  for (const name of names.filter(entry => entry.startsWith(DRAFT))) {
    await removeTree(join(dir, name));
  }
};

/**
 * @param {string[]} ids - Object ids
 * @returns {string} One per line
 */
const lines = ids => `${ids.join('\n')}\n`;

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {Workspace & { repoDir: string }} workspace - The review's checkout
 * @param {boolean} partial - Whether its repository is a partial clone
 * @param {Record<string, string>} [auth] - The job's git credential
 * @returns {Feed['fetch']} How to get what the repository does not have
 */
const fetcher = (context, { repoDir, remote }, partial, auth) => {
  if (remote && auth) {
    return ids => fetchObjects(context, repoDir, auth, lines(ids));
  }
  if (partial && !context.isolated) {
    // Git loads what a partial clone lacks once it is asked for.
    return ids =>
      context.probe(['cat-file', '--batch-check'], {
        ...context.at(repoDir, GIT_TIMEOUTS.fetch),
        input: lines(ids),
      });
  }
};

/**
 * The boundaries of a cut history, after asking the host for what lies behind.
 *
 * @param {Source} source - The project's objects
 * @param {Feed} feed - Where they come from
 * @returns {Promise<{ ids: string[], failed?: unknown }>} The commits where
 * history ends, and why asking failed
 */
const boundariesOf = async (source, { commonDir, fetch }) => {
  let found = await cuts(source, commonDir);
  let failed;
  if (found.length && fetch) {
    // What a job cut off comes back. What the host never sent stays cut.
    await fetch(found.flatMap(({ absent }) => absent)).catch(error => {
      failed = error;
    });
    found = await cuts(source, commonDir);
  }

  return { ids: found.map(({ id }) => id), failed };
};

/**
 * What the review's repository lacks of the history of some commits, then of
 * what a merge or a diff of them reads.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Copy} copy - The review's repository
 * @param {string[]} commits - Whose files it needs
 * @param {string[]} others - More it needs: files, by id
 * @returns {Promise<string[]>} The ids it lacks
 */
const contentsOf = async (context, copy, commits, others) => {
  const shared = await mergeBases(
    context,
    { cwd: copy.dir, env: ownEnv(context.env) },
    commits
  );

  return lacking(copy, [...commits, ...shared, ...others], ['--no-walk']);
};

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {Copy} copy - The review's repository
 * @param {Feed} feed - Where its objects come from
 * @returns {(need: string[], may?: unknown[], blobs?: string[]) => Promise<void>}
 * Brings commits it must have, those it gets if they are there, and files it
 * must have
 */
const loader = (context, copy, feed) => {
  /** @type {Set<string>} */
  const needed = new Set();
  /** @type {Set<string>} */
  const spare = new Set();

  /**
   * @param {string[]} need - Commits it must have
   * @param {unknown[]} [may] - Commits it gets if they are there
   * @param {string[]} [blobs] - Files it must have
   * @returns {Promise<void>}
   */
  const load = (need, may = [], blobs = []) =>
    withSource(copy, async source => {
      // What the daemon ends itself is no cut that a job could move.
      /** @type {Awaited<ReturnType<typeof boundariesOf>>} */
      let boundaries = { ids: feed.oldest ?? [] };
      if (!feed.oldest) {
        boundaries = await boundariesOf(source, feed);
      }
      await source.cut(boundaries.ids);
      const wanted = may.map(String).filter(id => objectId.test(id));
      const there = await source.types([...need, ...wanted]);
      const had = new Set([...needed, ...spare]);
      for (const id of need) {
        needed.add(id);
      }
      for (const id of wanted.filter(item => there.has(item))) {
        spare.add(id);
      }
      const fresh = [...new Set([...needed, ...spare])].filter(
        id => !had.has(id) && there.has(id)
      );
      if (fresh.length) {
        const not = had.size ? ['--not', ...had] : [];
        await source.pack(['--revs'], [...fresh, ...not]);
      }
      if (blobs.length) {
        await source.pack([], blobs);
      }
      const commits = [...new Set([...needed, ...spare])];
      await complete(copy, source, {
        fetch: feed.fetch,
        /** @returns {Promise<string[]>} What of the history is not there */
        lacks: () =>
          lacking(copy, commits, feed.partial ? ['--filter=blob:none'] : []),
      });
      await complete(copy, source, {
        fetch: feed.fetch,
        /** @returns {Promise<string[]>} What a diff of them lacks */
        lacks: () => contentsOf(context, copy, [...needed], blobs),
      });
      await complete(copy, source, {
        fetch: feed.fetch,
        spare: true,
        /** @returns {Promise<string[]>} What of an earlier state is not there */
        lacks: () => contentsOf(context, copy, commits, []),
      });
      if (!feed.oldest) {
        const { ids, failed } = boundaries;
        const stray = await strayCut(inCopy(copy), ids, commits, feed.whole);
        if (stray) {
          // With the host out of reach, a later attempt can get it.
          throw (
            failed ?? new PermanentJobError(cutMessage(feed.commonDir, stray))
          );
        }
      }
    });

  return load;
};

/**
 * The instructions of the last pull of a project on a file server, which
 * neither commit of a review has to contain.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The review
 * @param {Workspace} workspace - Its checkout
 * @param {Copy} copy - The review's repository, which they are read beside
 * @returns {Promise<InstructionFile[]>} The files
 */
const pulledInstructions = async (context, job, workspace, copy) => {
  const state = await readSnapshotState(context.paths.home, job.projectId);
  const commit = state?.commit;
  if (!commit) {
    return [];
  }
  const { dir } = context.paths.job(job.id);
  const draft = await makeDraft(dir);
  const pulled = { ...copy, dir: draft };
  await initRepo(pulled.dir, copy.format);
  await withSource(pulled, async source => {
    await source.cut([commit]);
    await source.pack(['--revs'], [commit]);
    await complete(pulled, source, {
      fetch: undefined,
      /** @returns {Promise<string[]>} What is not there yet */
      lacks: () => lacking(pulled, [commit], ['--no-walk']),
    });
  });
  const instructions = await trustedInstructions(
    { ...workspace, commonDir: pulled.dir },
    { defaultBranch: null, snapshot: commit },
    context.env
  );
  await removeTree(pulled.dir);

  return instructions;
};

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {Workspace & { repoDir: string }} workspace - The review's checkout
 * @param {string | null | undefined} defaultBranch - Of the project, for one
 * of the owner's own folders
 * @returns {Promise<string | null | undefined>} Where the default branch is
 */
const defaultTipOf = async (context, workspace, defaultBranch) => {
  if (!defaultBranch) {
    return workspace.defaultTip;
  }
  const name = `refs/heads/${defaultBranch}`;

  return resolveCommit(context, workspace.repoDir, name);
};

/**
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The review
 * @param {Workspace} workspace - Its checkout
 * @param {boolean} files - Whether the project is on a file server
 * @returns {Promise<string | null>} The target of a review in one of the
 * owner's folders
 */
const folderTarget = async (context, job, workspace, files) =>
  files || workspace.remote ? null : currentTarget(context, workspace, job);

/**
 * Makes a review's repository, complete for what is known before its target is,
 * and finds the instructions the reviewer may follow.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The review
 * @param {Workspace & { repoDir: string, commonDir: string, baseCommit: string }} workspace
 * - Its checkout
 * @param {{ project: Project, auth?: Record<string, string> }} from - Its
 * project and the job's git credential
 * @returns {Promise<{ copy: Copy, load: ReturnType<typeof loader> }>} It, and
 * what brings more
 */
const fill = async (context, job, workspace, { project, auth }) => {
  const { repoDir, commonDir, baseCommit: head, remote } = workspace;
  const { dir } = context.paths.job(job.id);
  const files = isFileProject(project);
  const draft = await makeDraft(dir);
  const copy = {
    dir: draft,
    from: join(commonDir, 'objects'),
    env: context.env,
    format: head,
  };
  await initRepo(copy.dir, head);
  const promisor = await context.probe(
    ['config', '--get-regexp', String.raw`^remote\..*\.promisor$`],
    context.at(repoDir)
  );
  const partial = Boolean(promisor);
  const fetch = fetcher(context, workspace, partial, auth);
  let oldest;
  if (files) {
    oldest = await beginnings(context, repoDir, job, head);
  }
  // One of the owner's folders can be a shallow clone.
  const own = files || remote ? undefined : project.defaultBranch;
  const usual = await defaultTipOf(context, workspace, own);
  const target = await folderTarget(context, job, workspace, files);
  const whole = remote
    ? []
    : [target, usual].filter(id => typeof id === 'string');
  const feed = { commonDir, partial, fetch, oldest, whole };
  const load = loader(context, copy, feed);
  /** @type {InstructionFile[] | undefined} */
  let instructions;
  if (files && parentReview(job)) {
    instructions = await pulledInstructions(context, job, workspace, copy);
  }
  await load(
    [head, ...(oldest ?? []), ...(remote && usual ? [usual] : [])],
    [job.metadata?.reviewBase, usual, target],
    (instructions ?? []).map(({ id }) => id)
  );
  if (!files && parentReview(job)) {
    instructions = await trustedInstructions(
      // As the host's tip for a folder too: the copy names no branch yet.
      { ...workspace, commonDir: copy.dir, remote: true, defaultTip: usual },
      { defaultBranch: project.defaultBranch, snapshot: null },
      context.env
    );
  }
  if (instructions) {
    Object.assign(workspace, { instructions });
  }
  await writeFile(join(copy.dir, 'HEAD'), `${head}\n`);

  return { copy, load };
};

/**
 * Gives a review its repository and points its checkout there.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Job} job - The review
 * @param {Workspace & { repoDir: string, commonDir: string, baseCommit: string }} workspace
 * - Its checkout, which gets the list of files and the repository
 * @param {{ project: Project, auth?: Record<string, string> }} from - Its
 * project and the job's git credential
 * @returns {Promise<ReviewRepository>} The repository
 */
export const shareHistory = async (context, job, workspace, from) => {
  const { baseCommit: head } = workspace;
  const { dir } = context.paths.job(job.id);
  // The executor made it, and set who may do what in it.
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await clearDrafts(dir);
  const { copy, load } = await fill(context, job, workspace, from);

  const history = historyOf(dir);
  await removeTree(history);
  await rename(copy.dir, history);
  copy.dir = history;

  const view = {
    ...workspace,
    gitDir: history,
    commonDir: history,
    history,
    pinned: true,
  };
  await checkOutAgain(context, workspace, view);
  Object.assign(workspace, { history });
  if (typeof job.metadata?.reviewCommit === 'string') {
    const options = worktreeOptions(context, view);
    const reviewFiles = await reviewPaths(job.metadata.reviewBase, head, args =>
      context.run(args, options)
    );
    Object.assign(workspace, { reviewFiles });
    Object.assign(view, { reviewFiles });
  }

  return {
    view,
    /**
     * @param {string[]} commits - What else it has to have
     * @returns {Promise<void>}
     */
    add: commits => load(commits),
    /** @returns {Promise<void>} */
    async seal() {
      if (!isFileProject(from.project)) {
        await writeRefs(context, copy, workspace, from.project);
      }
      await openToReaders(history);
    },
  };
};

/**
 * Removes a review's repository.
 *
 * @param {string} dir - The job's folder
 * @param {Workspace | null} [workspace] - The checkout that pointed there, which
 * gets its own Git folder back
 * @returns {Promise<void>}
 */
export const removeHistory = async (dir, workspace) => {
  const { root, gitDir, history } = workspace ?? {};
  // The checkout first, so that it never points at a repository that is gone.
  try {
    if (history && gitDir && root) {
      const kept = await pathExists(join(root, '.git'));
      if (kept) {
        await pointCheckout(root, gitDir);
      }
    }
  } finally {
    await removeTree(historyOf(dir));
    await clearDrafts(dir);
  }
};
