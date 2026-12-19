import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { commandFailure, runCommand } from '#core/process.mjs';

import { SETUP_TIMEOUT_MS } from './constants.mjs';
import { checkInstallTree } from './review-install.mjs';
import { sandboxedCommand } from './sandbox-probe.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { Workspace, WrapperRun } from './types.d.ts' */

/**
 * @param {Job} job - Job being prepared
 * @returns {boolean} Whether verification needs an independent tree
 */
export const parentReview = job =>
  job.kind === 'review' && job.mode === 'ro' && Boolean(job.parentId);

/**
 * @param {Workspace} workspace - Detached checkout
 * @param {string} scratch - Private job directory
 * @returns {string} Corresponding project directory in the export
 */
export const reviewCwd = (workspace, scratch) =>
  join(scratch, 'export', relative(workspace.root, workspace.cwd));

/**
 * Create the export as the wrapper user, including in isolated deployments.
 * Never reuse an earlier attempt's files or follow a linked project directory.
 *
 * @param {WrapperRun} run - Current attempt
 */
export const exportReview = async ({ spec, files, env }) => {
  const review = spec.review;
  if (!review) {
    return;
  }
  const { scratch } = files;
  await mkdir(scratch, { mode: 0o700 });
  const root = join(scratch, 'export');
  await mkdir(root, { mode: 0o700 });
  const below = relative(root, spec.cwd);
  if (below.split(sep).includes('..')) {
    throw new Error('unsafe review export directory');
  }
  await materialize(review.root, review.commit, scratch, env.PATH ?? '');
  const actual = await realpath(spec.cwd);
  const canonical = await realpath(root);
  if (actual !== join(canonical, relative(root, spec.cwd))) {
    throw new Error('unsafe review export directory');
  }
  if (spec.setup?.reviewInstall) {
    await checkInstallTree(root, spec.cwd);
  }
};

/**
 * A disposable repository has its own index, no checkout hooks or filters
 * and read-only access to the source objects. Override checkout conversions
 * even if the commit has its own attributes.
 *
 * @param {string} source - Detached checkout
 * @param {string} commit - Full object id
 * @param {string} scratch - Fresh private directory containing export/
 * @param {string} path - Executable search path
 */
export const materialize = async (source, commit, scratch, path) => {
  const repo = join(scratch, 'index');
  const git = exportGit(scratch, path);
  const objects = await git(
    '-c',
    `safe.directory=${source}`,
    '-C',
    source,
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'objects'
  );
  await git(
    'init',
    '--template=',
    `--object-format=${commit.length === 64 ? 'sha256' : 'sha1'}`,
    repo
  );
  const meta = join(repo, '.git');
  await mkdir(join(meta, 'info'), { recursive: true });
  await writeFile(
    join(meta, 'info', 'attributes'),
    '* -text -crlf -filter -ident -working-tree-encoding !eol\n'
  );
  await writeFile(
    join(meta, 'objects', 'info', 'alternates'),
    `${JSON.stringify(objects)}\n`
  );
  const local = ['-C', repo];
  const tree = await git(...local, 'rev-parse', '--verify', `${commit}^{tree}`);
  await git(...local, 'read-tree', tree);
  await git(
    ...local,
    'checkout-index',
    '-a',
    `--prefix=${join(scratch, 'export')}/`
  );
  const checked = await git(...local, 'write-tree');
  if (checked !== tree) {
    throw new Error('review export tree mismatch');
  }
  await rm(repo, { recursive: true });
};

/**
 * @param {string} scratch - Writable directory
 * @param {string} path - Executable search path
 * @returns {(...args:string[])=>Promise<string>} Isolated Git runner
 */
const exportGit = (scratch, path) => {
  const env = {
    PATH: path,
    HOME: scratch,
    TMPDIR: scratch,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
  };
  /** @param {string[]} args - Git command */
  return async (...args) => {
    const git = { command: 'git', args: ['--no-replace-objects', ...args] };
    const boxed = await sandboxedCommand([scratch], git, env);
    const result = await runCommand(boxed.command, boxed.args, {
      env,
      timeoutMs: SETUP_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw new Error(
        `review export requires working bubblewrap isolation: ${commandFailure(result)}`
      );
    }
    return result.stdout.trimEnd();
  };
};
