import { hash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { z } from 'zod';

import {
  syncDir,
  writeFileAtomic,
  writeJsonAtomic,
} from '#core/atomic-write.mjs';
import { MAX_COMMAND_OUTPUT_BYTES } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { readJsonFile } from '#core/fs.mjs';
import { sha } from '#services/review/verdict.mjs';

import { pinFolder, readPinned } from './checkout-files.mjs';
import { SETUP_MARKER } from './constants.mjs';
import { addWork, MERGE_FILE, objectId } from './merge-work.mjs';
import { assertStillLockedDown } from './repo-guard.mjs';
import { hasChanges } from './stage-files.mjs';
import { archiveIndex } from './unfinished-index.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {GitOptions,Workspace,WorkspaceContext} from './types.d.ts' */

/** @param {Job} job - Job to recover
 * @param {Workspace} workspace - Checkout
 * @returns {boolean} Whether this is ordinary work */
const eligible = (job, workspace) =>
  workspace.isGit &&
  job.kind === 'agent' &&
  job.mode === 'rw' &&
  job.createdBy !== 'merge-queue';

const previous = z.object({
  reason: z.enum([
    'cancelled',
    'time limit',
    'connection lost',
    'attempt failed',
    'usage limit',
  ]),
  id: z.string().regex(/^j_[a-zA-Z0-9_-]+$/),
  node: z.string(),
  fresh: z.boolean().optional(),
});

const REPLACEMENT = 'unfinished-replacement.json';
const replacement = z.object({
  root: z.string(),
  gitDir: z.string().nullable(),
  archive: z.string().regex(/^retained-[a-zA-Z0-9]+$/),
  phase: z.enum(['archiving', 'resetting']),
});

/** Only a missing marker permits the checkout to be used as it stands.
 * @param {string} jobDir - Job folder
 * @returns {Promise<boolean>} Whether a replacement is pending */
async function replacementPending(jobDir) {
  try {
    await lstat(join(jobDir, REPLACEMENT));
    return true;
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
    return false;
  }
}

/** Scope the file to the original project and source even if the project moves.
 * @param {WorkspaceContext} context - Node paths
 * @param {string} id - Original job
 * @param {Project} project - Current project
 * @returns {string} Private path removed with the job */
function snapshotPath(context, id, project) {
  const key = hash(
    'sha256',
    JSON.stringify([project.id, project.sourceKind, project.source])
  );
  return join(context.paths.job(id).dir, `unfinished-${key}.json`);
}

/** Pin the linked checkout's own metadata before touching its index.
 * @param {AsyncDisposableStack} stack - Lifetime of the directory
 * @param {Workspace} workspace - Job checkout
 * @param {WorkspaceContext} context - Git runner
 * @returns {Promise<string>} Pinned Git directory */
async function metadataFolder(stack, workspace, context) {
  const { gitDir } = workspace;
  if (!gitDir) {
    throw conflict('Missing worktree Git directory');
  }
  const actual = await context.run(
    ['rev-parse', '--absolute-git-dir'],
    worktreeOptions(context, workspace)
  );
  if (actual.trim() !== gitDir) {
    throw conflict('Cannot verify the retained worktree Git directory');
  }
  return pinFolder(stack, dirname(gitDir), basename(gitDir));
}

/** Where the work of a job starts. Counted from HEAD, a pending merge would
 * make upstream changes part of it, which a later target can have reverted.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {Job} job - Attempt
 * @returns {Promise<string>} Tree without any edit of the job */
async function startTree(context, workspace, job) {
  const options = worktreeOptions(context, workspace);
  const target = String(workspace.baseCommit);
  const fix = String(job.metadata?.fixCommit);
  let start = workspace.integratedTree ?? target;
  if (!workspace.integratedTree && objectId.test(fix)) {
    const landed = await context.probe(
      ['merge-base', '--is-ancestor', fix, target],
      options
    );
    start = landed === null ? fix : target;
  }
  const tree = await context.run(['rev-parse', `${start}^{tree}`], options);
  return sha.parse(tree.trim());
}

/** Save a tree and its new objects without creating a commit, ref or result.
 * @param {WorkspaceContext} context - Protected Git runner
 * @param {Workspace} workspace - Stopped checkout
 * @param {Job} job - Attempt
 * @param {Project} project - Source */
export async function saveUnfinished(context, workspace, job, project) {
  if (!eligible(job, workspace)) {
    return;
  }
  const pending = await replacementPending(context.paths.job(job.id).dir);
  if (pending) {
    throw conflict(
      'Cannot snapshot a checkout while its replacement is pending'
    );
  }
  await assertStillLockedDown(context, workspace);
  const options = worktreeOptions(context, workspace);
  const path = snapshotPath(context, job.id, project);
  // A tree cannot represent conflict stages. Keep the checkout as the only
  // recovery source until the agent has explicitly resolved them.
  await rm(path, { force: true });
  const unresolved = await context.run(
    ['ls-files', '--unmerged', '-z'],
    options
  );
  if (unresolved) {
    return;
  }
  const base = await startTree(context, workspace, job);
  await using stack = new AsyncDisposableStack();
  const dir = await metadataFolder(stack, workspace, context);
  const index = join(dir, 'index');
  const { bytes, mode } = await readPinned(index, MAX_COMMAND_OUTPUT_BYTES);
  let after;
  try {
    await addWork(context, options, workspace.gitDir);
    after = await context.run(['write-tree'], options);
  } finally {
    await writeFileAtomic(index, bytes, { mode: mode & 0o777 });
  }
  const tree = sha.parse(after.trim());
  // Unreferenced objects can be pruned after the worktree is removed.
  const data = await context.run(
    ['pack-objects', '--stdout', '--revs', '--quiet'],
    { ...options, input: `${tree}\n^${base}\n`, encoding: 'latin1' }
  );
  const pack = Buffer.from(data, 'latin1').toString('base64');
  await writeJsonAtomic(path, {
    base,
    tree,
    pack,
  });
}

/** @param {string} dir - Pinned folder
 * @returns {Promise<string[]>} What is in it beside Git's link, one character
 * for each byte, since names need not be UTF-8 */
async function entriesOf(dir) {
  const names = await readdir(dir, { encoding: 'latin1' });
  return names.filter(name => name !== '.git');
}

/** Move entries without descending into directories or following links,
 * including nested repositories.
 * @param {string[]} names - From `entriesOf`
 * @param {string} from - Pinned folder they are in
 * @param {string} to - Pinned folder without them */
async function moveEntries(names, from, to) {
  for (const name of names) {
    const [source, target] = [from, to].map(dir =>
      Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(name, 'latin1')])
    );
    await rename(source, target);
  }
  await syncDir(from);
  await syncDir(to);
}

/** Make a private folder under the job's retention policy.
 * @param {string} jobDir - Job folder
 * @returns {Promise<string>} Private archive */
async function archive(jobDir) {
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  const saved = await mkdtemp(join(jobDir, 'retained-'));
  await mkdir(join(saved, 'files'), { mode: 0o700 });
  return saved;
}

/** Complete the reset after every entry and the index are safely archived.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {string} metadata - Pinned Git directory */
async function resetFiles(context, workspace, metadata) {
  for (const name of [
    MERGE_FILE,
    'MERGE_HEAD',
    'MERGE_MSG',
    'MERGE_MODE',
    'AUTO_MERGE',
  ]) {
    await rm(join(metadata, name), { force: true });
  }
  const options = worktreeOptions(context, workspace);
  await context.run(['read-tree', '--reset', '-u', 'HEAD'], options);
  // Not the files: Git can see changes in those of every clean checkout.
  await context.run(['diff', '--cached', '--quiet'], options);
}

/** Whether a fresh start would lose something. Git may not look into
 * repositories in the checkout, so any of them counts.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job checkout
 * @returns {Promise<boolean>} False for a clean checkout */
async function holdsWork(context, options) {
  // The archive gets the index as it is, so nothing may refresh it here.
  const env = { ...options.env, GIT_OPTIONAL_LOCKS: '0' };
  const changed = await hasChanges(context, { ...options, env }, ['--ignored']);
  const merge = await context.probe(
    ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'],
    options
  );
  const folders = await context.run(['ls-tree', '-r', '-d', 'HEAD'], options);
  return changed || merge !== null || /^160000 /m.test(folders);
}

/** Archive first, with a durable record of whether the index is still live.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {string} jobDir - Job folder */
async function replaceFiles(context, workspace, jobDir) {
  await using stack = new AsyncDisposableStack();
  const root = await pinFolder(stack, workspace.root, '.');
  const metadata = await metadataFolder(stack, workspace, context);
  const entries = await entriesOf(root);
  const saved = await archive(jobDir);
  const files = await pinFolder(stack, saved, 'files');
  const marker = join(jobDir, REPLACEMENT);
  const pending = {
    root: workspace.root,
    gitDir: workspace.gitDir,
    archive: basename(saved),
  };
  await archiveIndex(context, workspace, metadata, saved);
  await rm(join(jobDir, SETUP_MARKER), { force: true });
  await writeJsonAtomic(marker, { ...pending, phase: 'archiving' });
  await moveEntries(entries, root, files);
  await writeJsonAtomic(marker, { ...pending, phase: 'resetting' });
  await resetFiles(context, workspace, metadata);
  await rm(marker);
  await syncDir(jobDir);
}

/** Undo an incomplete move, or finish a reset once the entire draft is safe.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {string} jobDir - Job folder
 * @returns {Promise<boolean>} Whether this finished a clean replacement */
async function resumeReplacement(context, workspace, jobDir) {
  const marker = join(jobDir, REPLACEMENT);
  const record = await readJsonFile(marker);
  const pending = replacement.safeParse(record);
  if (
    !pending.success ||
    workspace.created ||
    pending.data.root !== workspace.root ||
    pending.data.gitDir !== workspace.gitDir
  ) {
    throw conflict('Cannot verify the pending checkout replacement');
  }
  await using stack = new AsyncDisposableStack();
  const metadata = await metadataFolder(stack, workspace, context);
  const saved = join(jobDir, pending.data.archive);
  const files = await pinFolder(stack, saved, 'files');
  const root = await pinFolder(stack, workspace.root, '.');
  const resetting = pending.data.phase === 'resetting';
  const draft = await entriesOf(files);
  const present = await entriesOf(root);
  // What appeared since then goes to an archive of its own.
  const late = present.filter(name => resetting || draft.includes(name));
  if (late.length) {
    const aside = await archive(jobDir);
    const lateFiles = await pinFolder(stack, aside, 'files');
    await moveEntries(late, root, lateFiles);
  }
  if (resetting) {
    await resetFiles(context, workspace, metadata);
  } else {
    await moveEntries(draft, files, root);
  }
  await rm(marker);
  await syncDir(jobDir);
  return resetting;
}

/** Bring back what the previous attempt left on this node. Its checkout stays
 * as it is, with ignored files. Anything older is archived.
 * @param {WorkspaceContext} context - Protected Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {Job} job - New attempt
 * @param {{ prior: z.infer<typeof previous>, project: Project }} from - What stopped, and the current source
 * @returns {Promise<boolean>} Whether there are earlier edits */
async function carryOver(context, workspace, job, { prior, project }) {
  const options = worktreeOptions(context, workspace);
  if (prior.fresh || prior.node !== job.leaseNode) {
    if (workspace.created) {
      return false;
    }
    const full = await holdsWork(context, options);
    if (full) {
      await replaceFiles(context, workspace, context.paths.job(job.id).dir);
    }
    return false;
  }
  if (!workspace.created) {
    const dirty = await hasChanges(context, options);
    if (dirty) {
      return true;
    }
  }
  return restore(context, options, snapshotPath(context, prior.id, project));
}

/** @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {Job} job - New attempt
 * @returns {Promise<boolean>} Whether its branch has commits that are neither
 * upstream nor of the work it continues */
async function hasEarlierCommits(context, workspace, job) {
  const { fixCommit, finalCommits } = job.metadata;
  const known = [workspace.baseCommit, fixCommit, finalCommits?.commit];
  const newest = await context.run(
    [
      'rev-list',
      '--max-count=1',
      // The start of a job that moved can be a commit only its first node has.
      '--ignore-missing',
      'HEAD',
      ...known.filter(id => objectId.test(id)).map(id => `^${id}`),
    ],
    worktreeOptions(context, workspace)
  );
  return newest !== '';
}

/** Settle what earlier attempts left before the agent starts.
 * @param {WorkspaceContext} context - Protected Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {Job} job - New attempt
 * @param {Project} project - Current source */
export async function recover(context, workspace, job, project) {
  if (!eligible(job, workspace)) {
    return;
  }
  const { data: prior } = previous.safeParse(job.metadata?.unfinished);
  const jobDir = context.paths.job(job.id).dir;
  const pending = await replacementPending(jobDir);
  if (pending || prior) {
    await assertStillLockedDown(context, workspace);
  }
  let replaced = false;
  if (pending) {
    replaced = await resumeReplacement(context, workspace, jobDir);
  }
  if (prior) {
    workspace.recovered = false;
    if (!replaced) {
      const from = { prior, project };
      workspace.recovered = await carryOver(context, workspace, job, from);
    }
    workspace.earlierCommits = await hasEarlierCommits(context, workspace, job);
  }
  // The agent goes on from here. An older copy would undo what it does.
  await rm(snapshotPath(context, job.id, project), { force: true });
}

const snapshot = z.object({ base: sha, tree: sha, pack: z.base64() });

/** Restore only into the index and working files. A two-tree merge refuses
 * overlapping changes when the target has moved.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Prepared checkout
 * @param {string} path - Local snapshot
 * @returns {Promise<boolean>} Whether the new checkout received edits */
async function restore(context, options, path) {
  const record = await readJsonFile(path, {
    maxBytes: 2 * MAX_COMMAND_OUTPUT_BYTES,
  });
  const saved = snapshot.safeParse(record);
  if (!saved.success || saved.data.base === saved.data.tree) {
    return false;
  }
  const { base, tree, pack } = saved.data;
  const input = Buffer.from(pack, 'base64');
  const loaded = await context.probe(['index-pack', '--stdin', '--strict'], {
    ...options,
    input,
  });
  if (loaded === null) {
    return false;
  }
  const applied = await context.probe(
    ['read-tree', '-m', '-u', base, tree],
    options
  );
  return applied !== null;
}
