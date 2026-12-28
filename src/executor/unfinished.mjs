import { hash } from 'node:crypto';
import { rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { z } from 'zod';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { MAX_COMMAND_OUTPUT_BYTES } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { readJsonFile } from '#core/fs.mjs';
import { sha } from '#services/review/verdict.mjs';

import { pinFolder } from './checkout-files.mjs';
import { SETUP_MARKER } from './constants.mjs';
import { addWork } from './merge-work.mjs';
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
  await addWork(context, options, workspace.gitDir);
  const before = await context.run(['rev-parse', 'HEAD^{tree}'], options);
  const after = await context.run(['write-tree'], options);
  const base = sha.parse(before.trim());
  const tree = sha.parse(after.trim());
  // Unreferenced objects can be pruned after the worktree is removed.
  const data = await context.run(
    ['pack-objects', '--stdout', '--revs', '--quiet'],
    { ...options, input: `${tree}\n^${base}\n`, encoding: 'latin1' }
  );
  const pack = Buffer.from(data, 'latin1').toString('base64');
  await writeJsonAtomic(snapshotPath(context, job.id, project), {
    base,
    tree,
    pack,
  });
}

/** Unlink only untracked files Git lists, through pinned parents. Git clean
 * could enter nested repositories. Never recurse into an untracked repository.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {Job} job - Attempt
 * @param {boolean} local - Keep files that Git would include */
async function clearFiles(context, workspace, job, local) {
  const options = worktreeOptions(context, workspace);
  if (!local) {
    await context.run(['read-tree', '--reset', '-u', 'HEAD'], options);
  }
  const filters = local ? ['--ignored', '--exclude-standard'] : [];
  const names = await context.run(
    ['ls-files', '--others', '-z', ...filters],
    options
  );
  if (!names) {
    return;
  }
  // Ignored output from setup is no longer available.
  await rm(join(context.paths.job(job.id).dir, SETUP_MARKER), { force: true });
  const folders = new Map();
  for (const name of names.split('\0').filter(Boolean)) {
    if (
      name.includes('\uFFFD') ||
      name.endsWith('/') ||
      name.split('/').some(part => ['.', '..', '.git'].includes(part))
    ) {
      throw conflict(
        'Cannot safely clear an untracked path in the previous checkout'
      );
    }
    const parent = dirname(name);
    if (!folders.has(parent)) {
      folders.set(parent, []);
    }
    folders.get(parent).push(basename(name));
  }
  for (const [parent, files] of folders) {
    await using stack = new AsyncDisposableStack();
    const dir = await pinFolder(stack, workspace.root, parent);
    for (const name of files) {
      await unlink(join(dir, name));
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
  if (!workspace.created) {
    await clearFiles(context, workspace, job, local);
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
