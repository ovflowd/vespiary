import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict, hasErrorCode, notFound } from '#core/errors.mjs';
import { minimalEnv } from '#core/process.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { scrubError } from '#core/scrub.mjs';
import { truncate } from '#core/text.mjs';
import {
  changedFiles,
  filePatch,
  PLAIN_ENV,
  probePlain,
  runPlain,
} from '#git/range-diff.mjs';
import { SECRET_MAX_BYTES } from '#services/constants.mjs';
import { sha } from '#services/review/verdict.mjs';
import { createSourceGit } from '#sources/git.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { gitEnv } from './git.mjs';
import { removeTree } from './remove-tree.mjs';
import { DRAFT, keepUp } from './verified-repo.mjs';

/** @import { ChangedFile, FilePatch, Range } from '#git/range-diff.mjs' */
/** @import { Copy } from './verified-repo.mjs' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** @typedef {Pick<ModuleContext, 'services' | 'paths' | 'nodeId' | 'log'>} ChangesContext */

/**
 * @typedef {object} RecordedCommits
 * @property {string} target - The target branch's commit the job integrated
 * @property {string} start - Where the job's own changes start
 * @property {string} head - The job's last commit
 * @property {string | null} fix - The commit an automatic fix continued
 */

/**
 * @typedef {object} JobCommit
 * @property {string} sha - The commit
 * @property {string} subject - The first line of its message
 * @property {string} author - Its author's name
 * @property {number} at - When it was written, in epoch milliseconds
 */

/**
 * @typedef {object} JobChanges
 * @property {string} base - The commit the files are compared with
 * @property {string} head - The job's last commit
 * @property {string | null} note - Why more than the job's own work is
 * listed, or null
 * @property {JobCommit[]} commits - The job's commits, newest first, without
 * merges
 * @property {boolean} commitsTruncated - Whether there are older ones
 * @property {ChangedFile[]} files - The files changed, by path
 * @property {boolean} filesTruncated - Whether there are more
 */

const MAX_COMMITS = 100;
const MAX_FILES = 1000;
const MAX_TITLE = 300;
/** Read of a subject, so that a secret in the part shown is seen whole. */
const TITLE_INPUT = MAX_TITLE + SECRET_MAX_BYTES;
const SHA256_LENGTH = 64;

const ALL_ROUNDS =
  'Compared with the target branch, so earlier rounds can show too.';
const MERGED =
  'This job merged another branch, so changes from that branch are listed too.';

const git = createSourceGit();

/** One update at a time of each project's copy. */
const copies = createKeyedLocks();

/**
 * Where a job's own changes start. A fix of review autopilot shows its round
 * alone, from the last commit with a completed review, although the review of
 * it covers the whole work.
 *
 * @param {Job} job - The job
 * @returns {unknown} The commit, if it is recorded
 */
const roundStart = ({ createdBy, metadata }) => {
  const { fixCommit, commit, baseCommit, originalBase } = metadata;

  if (createdBy !== 'review-autopilot' || typeof fixCommit !== 'string') {
    return baseCommit;
  }
  const { lastReviewed = fixCommit } = metadata;

  return lastReviewed && lastReviewed !== commit
    ? lastReviewed
    : (originalBase ?? baseCommit);
};

/**
 * The commits the executor recorded for a job. Until a job succeeds, its
 * metadata can be what a client queued it with. The merge queue shows its own
 * candidates, which hold other jobs' work.
 *
 * @param {Job} job - The job
 * @returns {RecordedCommits} The commits
 */
const recordedCommits = job => {
  const { baseCommit, commit, commits, fixCommit } = job.metadata;
  const fix =
    job.createdBy === 'review-autopilot' && typeof fixCommit === 'string'
      ? fixCommit
      : null;
  const start = roundStart(job);

  if (
    job.state !== 'succeeded' ||
    job.createdBy === 'merge-queue' ||
    !(Number(commits) > 0) ||
    ![baseCommit, commit, start].every(value => sha.safeParse(value).success)
  ) {
    throw notFound(`job ${job.id} has no recorded changes`);
  }

  return {
    target: String(baseCommit),
    start: String(start),
    head: String(commit),
    fix,
  };
};

/**
 * The objects folder of a project's repository on this node.
 *
 * @param {ChangesContext} ctx - The paths
 * @param {Project} project - The project
 * @returns {Promise<string>} The folder
 */
const objectsOf = async ({ paths }, project) => {
  if (project.sourceKind !== 'path') {
    return join(paths.repo(project.name), '.git', 'objects');
  }

  // The folder can be a linked worktree, or below its repository's root.
  const out = await git.run(
    [
      ...HARDENED_GIT,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ],
    { cwd: project.source }
  );

  return out.trim();
};

/**
 * The repository the Changes tab reads: a person decides by what it shows, so
 * it is one of the daemon's, where each id is that of its content.
 *
 * @param {ChangesContext} ctx - The paths
 * @param {Project} project - The project
 * @param {object} read - What to read
 * @param {string} read.from - The objects folder that jobs can write
 * @param {string} read.target - The job's target
 * @param {AsyncDisposableStack} read.stack - Removes a copy made for this read
 * @returns {(commits: string[]) => Promise<string>} Brings commits, and says
 * which git directory has them
 */
const checkedCopy = ({ paths }, project, { from, target, stack }) => {
  const env = { ...gitEnv(minimalEnv(process.env)), ...PLAIN_ENV };
  /** @type {Copy} */
  const copy = {
    dir: join(paths.home, 'diffs', `${project.id}.checked`),
    from,
    env,
    format: target,
    // A job can make Git wait for ever, with a named pipe where an object
    // should be, so the lock of this project is not held for long.
    timeoutMs: GIT_TIMEOUTS.default,
  };
  /**
   * @param {string[]} commits - What it has to have
   * @returns {Promise<string>} The git directory that has them
   */
  const bring = async commits => {
    const done = await copies.run(copy.dir, () => keepUp(copy, commits));
    if (done) {
      return copy.dir;
    }
    // History is cut there: a copy for this read alone, so that no cut stays.
    const draft = await mkdtemp(join(paths.home, 'diffs', DRAFT));
    stack.defer(() => removeTree(draft));
    copy.dir = join(draft, 'copy');
    // A host has all history of its branches.
    copy.whole = project.sourceKind === 'path' ? [target] : [];

    return bring(commits);
  };

  return async commits => {
    try {
      const dir = await bring(commits);

      return dir;
    } catch (error) {
      // Changed objects are the state of this node, not a fault of the
      // request.
      throw error instanceof PermanentJobError
        ? conflict(error.message)
        : error;
    }
  };
};

/**
 * What to compare for a job. A fix that merged a newer target has that
 * target's changes after the commit it continued, so it is compared with the
 * target instead: other people's files must not show as the job's. Neither
 * may those of a target the job never merged, which older versions allowed.
 *
 * @param {ChangesContext} ctx - The services and paths
 * @param {Job} job - The job
 * @param {RecordedCommits} commits - Its commits
 * @param {AsyncDisposableStack} stack - Removes what is made for this read
 * @returns {Promise<{ plain: string, range: Range }>} The diff repository and
 * the range
 */
const openRange = async (ctx, job, { target, start, head, fix }, stack) => {
  if (head.length === SHA256_LENGTH) {
    throw conflict('Changes in a SHA-256 repository cannot be shown yet.');
  }

  const project = await ctx.services.projects.get(String(job.projectId));
  const from = await objectsOf(ctx, project);
  const deps = { git, paths: ctx.paths };
  const extra = sha.safeParse(fix).success ? [String(fix)] : [];
  const commits = [target, start, head, ...extra];
  const copy = checkedCopy(ctx, project, { from, target, stack });
  let plain = await copy(commits);
  // Fails in a shallow repository and without common history.
  const shared = await probePlain(deps, plain, ['merge-base', target, head]);
  const fork = shared?.trim() || target;
  // All of them again: a full copy is made anew, and would hold the fork alone.
  plain = await copy([...commits, fork]);
  // Prints nothing when `start` contains it, and fails when git cannot tell.
  const missing = await runPlain(deps, plain, [
    'rev-list',
    '--max-count=1',
    fork,
    '--not',
    start,
    '--',
  ]);

  return {
    plain,
    range: { base: start === target || missing ? fork : start, head },
  };
};

/**
 * Reads from a job's repository. Another node, or this one after a clean-up,
 * can lack the commits or, in a clone without file contents, only those.
 *
 * @template T
 * @param {ChangesContext} ctx - The nodes and logger
 * @param {Job} job - The job
 * @param {() => Promise<T>} read - Runs git
 * @returns {Promise<T>} What it read
 */
const readAt = async (ctx, job, read) => {
  try {
    const result = await read();

    return result;
  } catch (error) {
    if (!hasErrorCode(error, 'E_INTERNAL')) {
      throw error;
    }

    ctx.log.debug(
      { jobId: job.id, err: scrubError(error) },
      'could not read the changes of a job'
    );
    const nodes = await ctx.services.nodes.list();
    const name =
      nodes.find(node => node.id === job.leaseNode)?.name ??
      job.leaseNode ??
      'another node';

    throw conflict(
      job.leaseNode === ctx.nodeId
        ? `This job ran on ${name}, but Git could not read its changes there. The commits may be gone, or too large to compare.`
        : `This job ran on ${name}. Its changes can be read there.`,
      undefined,
      error
    );
  }
};

/**
 * git's arguments for the commits a job added.
 *
 * @param {RecordedCommits} commits - The job's commits
 * @returns {string[]} The arguments
 */
const addedCommits = ({ target, head, fix }) => [
  head,
  '--not',
  target,
  ...(fix === null ? [] : [fix]),
  '--',
];

/**
 * Whether a job merged something besides its target, such as a newer one: then
 * there are commits its own line of first parents does not have.
 *
 * @param {ChangesContext} ctx - The paths
 * @param {string} plain - The diff repository
 * @param {RecordedCommits} commits - The job's commits
 * @returns {Promise<boolean>} True when it did
 */
const mergedOthers = async (ctx, plain, commits) => {
  const deps = { git, paths: ctx.paths };
  const count = ['rev-list', '--count'];
  const range = addedCommits(commits);
  const all = await runPlain(deps, plain, [...count, ...range]);
  const own = await runPlain(deps, plain, [
    ...count,
    '--first-parent',
    ...range,
  ]);

  return all !== own;
};

/**
 * The job's commits, one more than is shown when there are more.
 *
 * @param {ChangesContext} ctx - The paths
 * @param {string} plain - The diff repository
 * @param {RecordedCommits} commits - The job's commits
 * @returns {Promise<JobCommit[]>} The commits, newest first
 */
const listCommits = async (ctx, plain, commits) => {
  const out = await runPlain({ git, paths: ctx.paths }, plain, [
    'log',
    '-z',
    '--no-merges',
    '--no-show-signature',
    `--max-count=${MAX_COMMITS + 1}`,
    '--format=tformat:%H%x00%an%x00%at%x00%s',
    ...addedCommits(commits),
  ]);
  const fields = out.split('\0');

  return Array.from({ length: Math.floor(fields.length / 4) }, (_, i) => {
    const [id = '', author = '', at, subject = ''] = fields.slice(i * 4);

    return { sha: id, subject, author, at: Number(at) * 1000 };
  });
};

/**
 * A file with the secrets in its names masked.
 *
 * @template {{ path: string, oldPath?: string }} T
 * @param {T} file - The file
 * @param {(text: string) => string} mask - Masks one text
 * @returns {T} The file to show
 */
const maskNames = (file, mask) => ({
  ...file,
  path: mask(file.path),
  ...(file.oldPath !== undefined && { oldPath: mask(file.oldPath) }),
});

/**
 * A subject or author to show.
 *
 * @param {string} text - It, of any length
 * @param {(text: string) => string} mask - Masks one text
 * @returns {string} The text, masked and cut
 */
const titleOf = (text, mask) =>
  truncate(mask(text.slice(0, TITLE_INPUT)), MAX_TITLE);

/**
 * The commits and files of a job, from the repository of this node.
 *
 * @param {ChangesContext} ctx - The services, paths, node id and logger
 * @param {Job} job - The job
 * @returns {Promise<JobChanges>} What it changed
 */
export const jobChanges = async (ctx, job) => {
  const recorded = recordedCommits(job);
  const mask = await ctx.services.secrets.masker();

  return readAt(ctx, job, async () => {
    await using stack = new AsyncDisposableStack();
    const { plain, range } = await openRange(ctx, job, recorded, stack);
    const merged = await mergedOthers(ctx, plain, recorded);
    const commits = await listCommits(ctx, plain, recorded);
    const files = await changedFiles({ git, paths: ctx.paths }, plain, range);
    const notes = [
      ...(recorded.fix && range.base !== recorded.fix ? [ALL_ROUNDS] : []),
      ...(merged ? [MERGED] : []),
    ];

    return {
      ...range,
      note: notes.join(' ') || null,
      commits: commits.slice(0, MAX_COMMITS).map(commit => ({
        ...commit,
        subject: titleOf(commit.subject, mask),
        author: titleOf(commit.author, mask),
      })),
      commitsTruncated: commits.length > MAX_COMMITS,
      files: files.slice(0, MAX_FILES).map(file => maskNames(file, mask)),
      filesTruncated: files.length > MAX_FILES,
    };
  });
};

/**
 * The diff of one file of a job, named as `jobChanges` shows it.
 *
 * @param {ChangesContext} ctx - The services, paths, node id and logger
 * @param {Job} job - The job
 * @param {string} path - The path
 * @returns {Promise<Pick<ChangedFile, 'path' | 'status' | 'oldPath'> & FilePatch>}
 * The diff
 */
export const jobFileDiff = async (ctx, job, path) => {
  const recorded = recordedCommits(job);
  const mask = await ctx.services.secrets.masker();

  return readAt(ctx, job, async () => {
    const deps = { git, paths: ctx.paths };
    await using stack = new AsyncDisposableStack();
    const { plain, range } = await openRange(ctx, job, recorded, stack);
    const files = await changedFiles(deps, plain, range);
    const file = files.find(item => mask(item.path) === path);

    if (!file) {
      throw notFound(`job ${job.id} changes no file ${path}`);
    }

    const { binary, truncated, patch } = await filePatch(deps, plain, range, {
      ...file,
      mask,
      asText: true,
    });
    const { status, oldPath } = file;

    return {
      ...maskNames({ path: file.path, status, oldPath }, mask),
      binary,
      truncated,
      patch,
    };
  });
};
