import { isUtf8 } from 'node:buffer';
import { mkdir, open, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { REAL_COMMITS_ENV } from '#core/constants.mjs';
import { readTextFile } from '#core/fs.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';
import { runToFile } from '#sources/stream.mjs';

import {
  REAL_OBJECTS,
  REAL_OBJECTS_ARGS,
  SETUP_TIMEOUT_MS,
} from './constants.mjs';
import { checkInstallTree } from './review-install.mjs';
import { clearInstructions, fitsInto } from './review-instructions.mjs';
import { showSubmodules, unhide } from './review-view.mjs';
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
  await materialize(readFrom(review), review.commit, scratch, env.PATH ?? '');
  await assertDirectory(root, spec.cwd);
  if (spec.setup?.reviewInstall) {
    await checkInstallTree(root, spec.cwd);
  }
};

/**
 * @param {string} root - The export
 * @param {string} cwd - Project folder in it
 */
const assertDirectory = async (root, cwd) => {
  const actual = await realpath(cwd);
  const canonical = await realpath(root);
  if (actual !== join(canonical, relative(root, cwd))) {
    throw new Error('unsafe review export directory');
  }
};

/**
 * Puts the export in order once setup is over, before the CLI reads it: every
 * file of the reviewed commit as the commit has it, whatever setup did to it,
 * and the instructions the reviewer may follow in place of the reviewed ones.
 * What setup added stays.
 *
 * @param {WrapperRun} run - Current attempt
 */
export const settleExport = async ({ spec, files, env }) => {
  const { review } = spec;
  if (!review) {
    return;
  }
  const { scratch } = files;
  const root = join(scratch, 'export');
  const index = await privateIndex(
    readFrom(review),
    review.commit,
    scratch,
    env.PATH ?? ''
  );
  const { git, repo } = index;
  const local = ['-C', repo];
  if (spec.setup) {
    const tree = [`--git-dir=${join(repo, '.git')}`, `--work-tree=${root}`];
    await git([...local, 'read-tree', review.commit]);
    // Compares contents, so that untouched files keep their times.
    await git(['-C', root, ...tree, 'update-index', '-q', '--refresh']);
    await git(['-C', root, ...tree, 'checkout-index', '-f', '-a']);
    await git([...local, 'read-tree', '--empty']);
  }
  await assertDirectory(root, spec.cwd);
  await clearInstructions(root, spec.cwd);
  const lines = [];
  for (const { mode, id, path } of review.instructions) {
    const fits = await fitsInto(root, path);
    if (fits) {
      lines.push(`${mode} ${id}\t${path}\0`);
    }
  }
  if (lines.length) {
    const input = lines.join('');
    await git([...local, 'update-index', '-z', '--index-info'], { input });
    await git([...local, 'checkout-index', '-f', '-a', `--prefix=${root}/`]);
  }
  await attachHistory(index, root, review.commit);
  env.VESPIARY_GATE_REPO = review.root;
};

/**
 * The review's own repository, else its checkout. Not through the checkout,
 * whose `.git` file a job can write.
 *
 * @param {{ root: string, history?: string }} review - What to export
 * @returns {string} Where to read
 */
const readFrom = ({ root, history }) => history ?? root;

/**
 * Only after setup has ended and its repositories are gone. Keep our own
 * index and detached HEAD, never the source config, hooks or worktree.
 * @param {Awaited<ReturnType<typeof privateIndex>>} index - Private repository
 * @param {string} root - Export directory
 * @param {string} commit - Reviewed object id
 */
const attachHistory = async ({ git, repo, from, objects }, root, commit) => {
  const local = ['-C', repo];
  const meta = join(repo, '.git');
  const shallow = await readTextFile(join(dirname(objects), 'shallow'));
  if (shallow) {
    if (
      !shallow
        .trimEnd()
        .split('\n')
        .every(id => id.length === commit.length && /^[a-f0-9]+$/.test(id))
    ) {
      throw new Error('invalid review history boundary');
    }
    await writeFile(join(meta, 'shallow'), shallow);
  }
  await writeFile(join(meta, 'HEAD'), `${commit}\n`);
  await git([...local, 'read-tree', commit]);
  await copyRefs(git, repo, from);
  await showSubmodules(
    args => git([...local, ...args]),
    join(meta, 'config'),
    commit
  );
  const tree = ['-C', root, `--git-dir=${meta}`, `--work-tree=${root}`];
  await unhide(
    (args, input) => git([...tree, ...args], { input, encoding: 'latin1' }),
    root
  );
  await writeFile(join(root, '.git'), 'gitdir: ../index/.git\n', {
    flag: 'wx',
  });
};

/**
 * Git's update-ref accepts C-quoted bytes. Git forbids tabs and newlines
 * in names, so split the listing as Latin-1 (one character per byte) and
 * escape bytes that would change on the way through UTF-8 stdin.
 * @param {string} name - Raw ref bytes as Latin-1
 * @returns {string} An ASCII argument for update-ref
 */
const quotedRef = name =>
  `"${name.replaceAll(
    /["\\\x80-\xff]/gu,
    byte => `\\${byte.charCodeAt(0).toString(8).padStart(3, '0')}`
  )}"`;

/**
 * Spool Git's listing to disk and create direct refs in bounded batches.
 * @param {ReturnType<typeof exportGit>} git - Sandboxed Git
 * @param {string} repo - Private repository
 * @param {string[]} from - Source repository arguments
 */
const copyRefs = async (git, repo, from) => {
  const listing = join(repo, 'review-refs');
  await git(
    [
      ...from,
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(symref)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ],
    { outFile: listing }
  );
  {
    await using file = await open(listing);
    const local = ['-C', repo];
    const update = [...local, 'update-ref', '--stdin'];
    const batch = [];
    for await (const line of file.readLines({
      autoClose: false,
      encoding: 'latin1',
    })) {
      const [ref, id, symbolic] = line.split('\t');
      if (symbolic) {
        const bytes = Buffer.from(ref, 'latin1');
        if (!isUtf8(bytes) || !isUtf8(Buffer.from(symbolic, 'latin1'))) {
          // A non-UTF-8 name cannot travel through Node's argv.
          await git(update, {
            input: `symref-create ${quotedRef(ref)} ${quotedRef(symbolic)}\n`,
          });
          continue;
        }
        // The symref atom follows chains. Read the immediate target.
        const name = bytes.toString();
        const target = await git([
          ...from,
          'symbolic-ref',
          '--no-recurse',
          '--',
          name,
        ]);
        await git([...local, 'symbolic-ref', '--', name, target]);
      } else {
        batch.push(`create ${quotedRef(ref)} ${id}\n`);
        if (batch.length === 4096) {
          await git(update, { input: batch.join('') });
          batch.length = 0;
        }
      }
    }
    if (batch.length) {
      await git(update, { input: batch.join('') });
    }
  }
  await rm(listing);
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
 * @returns {Promise<{ git: ReturnType<typeof exportGit>; repo: string; from: string[]; objects: string; }>} The repository and Git for it
 */
const privateIndex = async (source, commit, scratch, path) => {
  const repo = join(scratch, 'index');
  const git = exportGit(scratch, path);
  const from = ['-c', `safe.directory=${source}`, '-C', source];
  const objects = await git([
    ...from,
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'objects',
  ]);
  await git([
    'init',
    '--template=',
    `--object-format=${commit.length === 64 ? 'sha256' : 'sha1'}`,
    repo,
  ]);
  // For a Git that does not get the reviewer's environment.
  for (const [key, value] of REAL_OBJECTS) {
    await git(['-C', repo, 'config', key, value]);
  }
  const meta = join(repo, '.git');
  await mkdir(join(meta, 'info'), { recursive: true });
  await writeFile(
    join(meta, 'info', 'attributes'),
    // Every file shows as text, whatever the reviewed commit says about it.
    '* diff -text -crlf -filter -ident -working-tree-encoding !eol\n'
  );
  await writeFile(
    join(meta, 'objects', 'info', 'alternates'),
    `${JSON.stringify(objects)}\n`
  );

  return { git, repo, from, objects };
};

/**
 * Writes the files of a commit into the export.
 *
 * @param {string} source - Detached checkout
 * @param {string} commit - Full object id
 * @param {string} scratch - Fresh private directory containing export/
 * @param {string} path - Executable search path
 */
export const materialize = async (source, commit, scratch, path) => {
  const { git, repo } = await privateIndex(source, commit, scratch, path);
  const local = ['-C', repo];
  const tree = await git([
    ...local,
    'rev-parse',
    '--verify',
    `${commit}^{tree}`,
  ]);
  await git([...local, 'read-tree', tree]);
  await git([
    ...local,
    'checkout-index',
    '-a',
    `--prefix=${join(scratch, 'export')}/`,
  ]);
  const checked = await git([...local, 'write-tree']);
  if (checked !== tree) {
    throw new Error('review export tree mismatch');
  }
  await rm(repo, { recursive: true });
};

/**
 * @param {string} scratch - Writable directory
 * @param {string} path - Executable search path
 * @returns {(args: string[], io?: {input?: string | Buffer, outFile?: string, encoding?: 'utf8' | 'latin1'}) => Promise<string>} Isolated Git runner
 */
const exportGit = (scratch, path) => {
  const env = {
    PATH: path,
    HOME: scratch,
    TMPDIR: scratch,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    ...REAL_COMMITS_ENV,
  };
  /** @param {string[]} args - Git command
   * @param {{input?: string | Buffer, outFile?: string, encoding?: 'utf8' | 'latin1'}} [io]
   * Stdin, a file for stdout, or how to read stdout
   * @returns {Promise<string>} Git stdout without its final newline, if captured
   */
  return async (args, { input, outFile, encoding } = {}) => {
    const git = {
      command: 'git',
      args: ['--no-replace-objects', ...REAL_OBJECTS_ARGS, ...args],
    };
    const boxed = await sandboxedCommand([scratch], git, env);
    const options = { env, timeoutMs: SETUP_TIMEOUT_MS };
    const running =
      outFile === undefined
        ? runCommand(boxed.command, boxed.args, {
            ...options,
            input,
            encoding,
          })
        : runToFile(boxed.command, boxed.args, { ...options, outFile });
    const result = await running;
    if (result.code !== 0) {
      const isolation =
        result.errorCode === 'ENOENT' ||
        result.errorCode === 'EACCES' ||
        result.stderr.startsWith('bwrap:');
      const reason = isolation
        ? 'review export requires working bubblewrap isolation'
        : 'review export Git command failed';
      throw new Error(`${reason}: ${commandFailure(result)}`);
    }
    return result.stdout.replace(/\n$/, '');
  };
};
