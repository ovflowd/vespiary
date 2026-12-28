import { hash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { z } from 'zod';

import { openRegular } from '#cluster/files/roots.mjs';
import { writeFileAtomic, writeJsonAtomic } from '#core/atomic-write.mjs';
import { MAX_COMMAND_OUTPUT_BYTES } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { readJsonFile } from '#core/fs.mjs';
import { sha } from '#services/review/verdict.mjs';

import { pinFolder, readPinned } from './checkout-files.mjs';
import { SETUP_MARKER } from './constants.mjs';
import { addWork, MERGE_FILE } from './merge-work.mjs';
import { assertStillLockedDown } from './repo-guard.mjs';
import { hasChanges } from './stage-files.mjs';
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

/** Save a tree and its new objects without creating a commit, ref or result.
 * @param {WorkspaceContext} context - Protected Git runner
 * @param {Workspace} workspace - Stopped checkout
 * @param {Job} job - Attempt
 * @param {Project} project - Source */
export async function saveUnfinished(context, workspace, job, project) {
  if (!eligible(job, workspace)) {
    return;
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
  const before = await context.run(['rev-parse', 'HEAD^{tree}'], options);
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
  const base = sha.parse(before.trim());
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

/** Keep a private copy under the job's retention policy. Move entries without
 * descending into directories or following links, including nested repositories.
 * @param {AsyncDisposableStack} stack - Lifetime of the archive
 * @param {string} jobDir - Job folder
 * @returns {Promise<string>} Pinned archive */
async function archive(stack, jobDir) {
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  const saved = await mkdtemp(join(jobDir, 'retained-'));
  const dir = await pinFolder(stack, saved, '.');
  await mkdir(join(dir, 'files'), { mode: 0o700 });
  return dir;
}

/** Start again from the branch tip. A different last node is no permission
 * to delete this node's draft. Keep its index and files together, then let
 * base integration recompute the merge against the current target.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {string} jobDir - Job folder */
async function replaceFiles(context, workspace, jobDir) {
  await using stack = new AsyncDisposableStack();
  const root = await pinFolder(stack, workspace.root, '.');
  const metadata = await metadataFolder(stack, workspace, context);
  const saved = await archive(stack, jobDir);
  // A large index must not prevent a clean retry. Stream it from a pinned
  // regular file and finish the copy before moving any working files.
  {
    await using index = await openRegular(join(metadata, 'index'));
    const { size, nlink } = await index.stat();
    if (nlink !== 1) {
      throw conflict('Cannot archive an index with another name');
    }
    await using copy = await open(join(saved, 'index'), 'wx', 0o600);
    await copy.writeFile(
      index.createReadStream({ autoClose: false, end: size })
    );
    const written = await copy.stat();
    if (written.size !== size) {
      throw conflict('The index changed while saving the previous checkout');
    }
    await copy.sync();
  }
  await rm(join(jobDir, SETUP_MARKER), { force: true });
  const entries = await readdir(root);
  if (entries.some(name => name.includes('\uFFFD'))) {
    throw conflict('Cannot safely archive an unrecognized checkout path');
  }
  for (const name of entries) {
    if (name !== '.git') {
      await rename(join(root, name), join(saved, 'files', name));
    }
  }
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
}

/** Remove ignored output only. If Git stops at a repository boundary, move
 * that directory intact and keep the live draft and any conflict stages.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {string} jobDir - Job folder */
async function clearIgnored(context, workspace, jobDir) {
  const options = worktreeOptions(context, workspace);
  const names = await context.run(
    ['ls-files', '--others', '-z', '--ignored', '--exclude-standard'],
    options
  );
  if (!names) {
    return;
  }
  await rm(join(jobDir, SETUP_MARKER), { force: true });
  const folders = new Map();
  for (const name of names.split('\0').filter(Boolean)) {
    const directory = name.endsWith('/');
    const path = directory ? name.slice(0, -1) : name;
    if (
      path.includes('\uFFFD') ||
      path.split('/').some(part => ['', '.', '..', '.git'].includes(part))
    ) {
      throw conflict(
        'Cannot safely clear an untracked path in the previous checkout'
      );
    }
    const parent = dirname(path);
    if (!folders.has(parent)) {
      folders.set(parent, []);
    }
    folders.get(parent).push({ name: basename(path), directory });
  }
  for (const [parent, files] of folders) {
    await using stack = new AsyncDisposableStack();
    const dir = await pinFolder(stack, workspace.root, parent);
    for (const { name, directory } of files) {
      if (directory) {
        const saved = await archive(stack, jobDir);
        const target = join(saved, 'files', parent);
        await mkdir(target, { recursive: true, mode: 0o700 });
        await rename(join(dir, name), join(target, name));
      } else {
        await unlink(join(dir, name));
      }
    }
  }
}

/** Reuse the checkout when possible. Restore a local tree only to clean files,
 * atomically, so a moved base cannot leave a partial restore.
 * @param {WorkspaceContext} context - Protected Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {Job} job - New attempt
 * @param {Project} project - Current source */
export async function recover(context, workspace, job, project) {
  const prior = previous.safeParse(job.metadata?.unfinished);
  if (!prior.success || !eligible(job, workspace)) {
    return;
  }
  const { id, node, fresh } = prior.data;
  workspace.recovered = false;
  await assertStillLockedDown(context, workspace);
  const options = worktreeOptions(context, workspace);
  const local = !fresh && node === job.leaseNode;
  if (fresh) {
    await rm(snapshotPath(context, job.id, project), { force: true });
  }
  if (!workspace.created) {
    const jobDir = context.paths.job(job.id).dir;
    if (local) {
      await clearIgnored(context, workspace, jobDir);
    } else {
      await replaceFiles(context, workspace, jobDir);
    }
    const dirty = await hasChanges(context, options);
    if (dirty && !local) {
      throw conflict(
        'Could not clear previous edits. Check the retained worktree before retrying.'
      );
    }
    if (dirty) {
      workspace.recovered = true;
      return;
    }
  }
  if (!local || ['attempt failed', 'usage limit'].includes(prior.data.reason)) {
    return;
  }
  workspace.recovered = await restore(
    context,
    options,
    snapshotPath(context, id, project)
  );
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
