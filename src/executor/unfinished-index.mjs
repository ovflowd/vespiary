import { open, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openRegular } from '#cluster/files/roots.mjs';
import { conflict } from '#core/errors.mjs';

import { GIT_TIMEOUTS, OFFLINE_GIT } from './constants.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import {Workspace, WorkspaceContext} from './types.d.ts' */

/** Copy an index file without a size limit or following links.
 * @param {string} from - Pinned index path
 * @param {string} to - Private archive path */
async function copyIndex(from, to) {
  await using index = await openRegular(from);
  const { size, nlink } = await index.stat();
  if (nlink !== 1) {
    throw conflict('Cannot archive an index with another name');
  }
  await using copy = await open(to, 'wx', 0o600);
  await copy.writeFile(index.createReadStream({ autoClose: false, end: size }));
  const written = await copy.stat();
  if (written.size !== size) {
    throw conflict('The index changed while saving the previous checkout');
  }
  await copy.sync();
}

/** Give the archived index its own copies of objects, including conflict and
 * resolve-undo stages. Gitlinks refer to commits in another repository.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job checkout
 * @param {string} metadata - Pinned checkout metadata
 * @param {string} saved - Private archive */
export async function archiveIndex(context, workspace, metadata, saved) {
  const options = worktreeOptions(context, workspace);
  await copyIndex(join(metadata, 'index'), join(saved, 'index'));
  // The jail disables split-index writes. Copy the bases alongside the raw
  // index even when Git reads the entries with split indexing disabled. A
  // pending merge is one with its other parent.
  const entries = await readdir(metadata);
  for (const name of entries) {
    if (
      /^(?:MERGE_HEAD|sharedindex\.(?:[a-f0-9]{40}|[a-f0-9]{64}))$/.test(name)
    ) {
      await copyIndex(join(metadata, name), join(saved, name));
    }
  }
  const format = await context.run(
    ['rev-parse', '--show-object-format'],
    options
  );
  const privateRepo = {
    cwd: saved,
    env: { ...context.env, ...OFFLINE_GIT },
    timeoutMs: GIT_TIMEOUTS.worktreeAdd,
  };
  await context.run(
    [
      'init',
      '--bare',
      '--quiet',
      '--template=',
      `--object-format=${format.trim()}`,
    ],
    privateRepo
  );
  // The jail gives this private directory write access and the original
  // objects read access. Remove the alternates file once the pack is complete.
  const alternates = join(saved, 'objects', 'info', 'alternates');
  await writeFile(
    alternates,
    `${join(String(workspace.commonDir), 'objects')}\n`,
    { flag: 'wx' }
  );
  await context.run(
    [
      'pack-objects',
      '--quiet',
      '--window=0',
      '--revs',
      '--indexed-objects',
      'objects/pack/index',
    ],
    { ...privateRepo, input: '' }
  );
  await unlink(alternates);
}
