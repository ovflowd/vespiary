import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';

import {
  DIFF_CACHE_WRITES,
  MAX_DIFF_INPUT_BYTES,
  MAX_PATCH_BYTES,
} from './constants.mjs';
import { markdownPreview } from './markdown-preview.mjs';

/** @import { FileChange, SourcesDeps, SourceWrite } from './types.d.ts' */

/** @typedef {Pick<SourcesDeps, 'git' | 'paths' | 'nodeId'>} DiffDeps */

/**
 * @typedef {object} DiffProject
 * @property {string} id - The project's id, which names its diff repository
 * @property {string} name - Its name, which names its snapshot repository
 */

/**
 * @typedef {object} WriteFile
 * @property {string} path - The path, the new one for a rename
 * @property {'add' | 'modify' | 'delete' | 'rename'} status - What happens
 * to it
 * @property {string} [oldPath] - The path a rename moves it from
 * @property {number} additions - Lines added, 0 for a binary file
 * @property {number} deletions - Lines removed, 0 for a binary file
 * @property {boolean} binary - Whether git compares it as binary
 */

/**
 * @typedef {object} FileDiff
 * @property {string} path - The path asked for
 * @property {WriteFile['status']} status - What happens to it
 * @property {string} [oldPath] - The path a rename moves it from
 * @property {boolean} binary - Whether git compares it as binary
 * @property {boolean} truncated - Whether the patch was cut, or left out
 * for a file too large to compare
 * @property {string} patch - The unified diff, empty for a binary file
 * @property {{source: string, truncated: boolean}} [markdown] - A bounded Markdown file preview
 */

// The snapshot repository's `info/attributes` unsets `diff` for every path,
// so git there calls every file binary. Diffs run in a bare repository of
// their own that borrows the snapshot's objects. It sits in a 0700 directory
// of the daemon's, outside the snapshot's git dir, which an isolated agent can
// add files to: its refs, attributes and config are only the daemon's.
const DIFFS_DIR = 'diffs';

// No system or global config, no attributes file, no replace refs: what git
// shows depends only on the write's two commits.
const PLAIN_ENV = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
});

/** @type {Map<string, Promise<string>>} */
const plainDirs = new Map();

/** @type {Map<string, WriteFile[]>} */
const cache = new Map();

/**
 * Splits `--numstat -z` counts: `-` for a binary file.
 *
 * @param {string} counts - `added\tdeleted\t`
 * @returns {{ additions: number, deletions: number, binary: boolean }} The
 * counts
 */
const countsOf = counts => {
  const [added = '', deleted = ''] = counts.split('\t');
  const binary = added === '-' || deleted === '-';

  return {
    additions: binary ? 0 : Number(added),
    deletions: binary ? 0 : Number(deleted),
    binary,
  };
};

/**
 * Parses `git diff --numstat -z` output. A rename's record is its counts,
 * then its old and new paths as two more fields.
 *
 * @param {string} raw - The output
 * @returns {{ path: string, oldPath?: string, additions: number, deletions: number, binary: boolean }[]}
 * One entry per changed path or rename
 */
export const parseNumstat = raw => {
  const fields = raw.split('\0');
  const entries = [];
  let i = 0;

  while (i < fields.length) {
    const record = fields[i] ?? '';
    const [added, deleted, ...rest] = record.split('\t');

    if (added === undefined || deleted === undefined) {
      i += 1;
      continue;
    }

    const counts = countsOf(`${added}\t${deleted}`);
    const path = rest.join('\t');

    if (path) {
      entries.push({ path, ...counts });
      i += 1;
    } else {
      entries.push({
        path: fields[i + 2] ?? '',
        oldPath: fields[i + 1] ?? '',
        ...counts,
      });
      i += 3;
    }
  }

  return entries;
};

/**
 * Whether a path is a directory of this process's user that no one else can
 * reach into.
 *
 * @param {string} path - The path
 * @returns {Promise<boolean>} True when it is
 */
const isPrivateDir = async path => {
  const info = await lstatOrNull(path);

  return (
    info !== null &&
    info.isDirectory() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o077) === 0
  );
};

/**
 * Makes a private directory, replacing whatever else is at its path.
 *
 * @param {string} path - The directory
 * @returns {Promise<boolean>} Whether it was made new
 */
const ensurePrivateDir = async path => {
  const ok = await isPrivateDir(path);

  if (ok) {
    return false;
  }

  await rm(path, { recursive: true, force: true });
  await mkdir(path, { mode: 0o700 });

  return true;
};

/**
 * Makes a project's diff repository, or checks the one there, and points
 * its `alternates` at the snapshot's objects.
 *
 * @param {DiffDeps} deps - git and paths
 * @param {DiffProject} project - The project
 * @returns {Promise<string>} Its git directory
 */
const makePlain = async (deps, project) => {
  const root = join(deps.paths.home, DIFFS_DIR);

  await ensurePrivateDir(root);
  const plain = join(root, project.id);
  const fresh = await ensurePrivateDir(plain);
  const head = await lstatOrNull(join(plain, 'HEAD'));

  if (fresh || !head?.isFile()) {
    await deps.git.run(['init', '--bare', '--quiet', '--template=', plain], {
      cwd: root,
      env: PLAIN_ENV,
    });
  }

  const alternates = join(plain, 'objects', 'info', 'alternates');
  const objects = `${join(deps.paths.repo(project.name), '.git', 'objects')}\n`;
  const current = await lstatOrNull(alternates);
  let text = null;

  if (current?.isFile()) {
    text = await readFile(alternates, 'utf8');
  }

  if (text !== objects) {
    await writeFileAtomic(alternates, objects);
  }

  return plain;
};

/**
 * Drops a diff repository from the cache if making it failed, so the next
 * request tries again.
 *
 * @param {string} key - Its cache key
 * @param {Promise<string>} made - Making it
 * @returns {Promise<void>}
 */
const forgetOnFailure = async (key, made) => {
  try {
    await made;
  } catch {
    plainDirs.delete(key);
  }
};

/**
 * A project's diff repository: a bare repository holding nothing of its own
 * that reads the snapshot's objects through `alternates`. Made once per
 * project and snapshot path.
 *
 * @param {DiffDeps} deps - git and paths
 * @param {DiffProject} project - The project
 * @returns {Promise<string>} Its git directory
 */
const plainGitDir = (deps, project) => {
  const key = `${project.id}\0${project.name}`;
  const known = plainDirs.get(key);

  if (known) {
    return known;
  }

  const made = makePlain(deps, project);

  plainDirs.set(key, made);
  forgetOnFailure(key, made);

  return made;
};

/**
 * git's arguments in the diff repository: pathspecs taken literally, and no
 * config, attributes, replace refs or hooks but its own.
 *
 * @param {string} plain - The diff repository
 * @param {string[]} args - The command and its arguments
 * @returns {string[]} The arguments
 */
const plainArgs = (plain, args) => [
  ...HARDENED_GIT,
  '--no-replace-objects',
  '--literal-pathspecs',
  `--git-dir=${plain}`,
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.quotePath=false',
  ...args,
];

/**
 * Runs git in the diff repository.
 *
 * @param {DiffDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {string[]} args - The command and its arguments
 * @returns {Promise<string>} git's stdout
 */
const runPlain = (deps, plain, args) =>
  deps.git.run(plainArgs(plain, args), { cwd: plain, env: PLAIN_ENV });

/**
 * Throws unless both commits of a write are in this node's snapshot
 * repository.
 *
 * @param {DiffDeps} deps - git and the node id
 * @param {string} plain - The diff repository
 * @param {SourceWrite} write - The write
 * @returns {Promise<void>}
 */
const assertCommits = async (deps, plain, write) => {
  for (const commit of [write.baseCommit, write.headCommit]) {
    const found = await deps.git.probe(
      plainArgs(plain, ['cat-file', '-e', `${commit}^{commit}`]),
      { cwd: plain, env: PLAIN_ENV }
    );

    if (found === null) {
      throw conflict(
        write.nodeId === deps.nodeId
          ? `the commits of write ${write.id} are gone from this node's snapshot`
          : `the commits of write ${write.id} are not on this node; it was proposed on node ${write.nodeId}`
      );
    }
  }
};

/**
 * What happens to each of a write's files, with line counts. A delete and
 * an add of the write that git pairs as a rename are shown as one rename.
 *
 * @param {DiffDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {SourceWrite} write - The write
 * @returns {Promise<WriteFile[]>} The files, by path
 */
const listFiles = async (deps, plain, write) => {
  /** @type {Map<string, FileChange['action']>} */
  const actions = new Map(
    write.changes.map(change => [change.path, change.action])
  );
  const range = [write.baseCommit, write.headCommit, '--'];
  const pairs = await runPlain(deps, plain, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--numstat',
    '-z',
    '-M',
    ...range,
  ]);
  const renamed = parseNumstat(pairs);
  /** @type {Map<string, WriteFile>} */
  const files = new Map();

  for (const entry of renamed) {
    const { oldPath, ...counts } = entry;

    if (
      oldPath &&
      actions.get(oldPath) === 'delete' &&
      actions.get(entry.path) === 'add'
    ) {
      files.set(entry.path, { ...counts, status: 'rename', oldPath });
    }
  }

  const covered = new Set(
    [...files.values()].flatMap(file => [file.path, file.oldPath])
  );
  const rest = write.changes.filter(change => !covered.has(change.path));

  if (rest.length > 0) {
    const raw = await runPlain(deps, plain, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--numstat',
      '-z',
      '--no-renames',
      ...range,
    ]);
    const stats = new Map(parseNumstat(raw).map(entry => [entry.path, entry]));

    for (const change of rest) {
      const stat = stats.get(change.path);

      files.set(change.path, {
        path: change.path,
        status: change.action,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        binary: stat?.binary ?? false,
      });
    }
  }

  return [...files.values()].toSorted((a, b) =>
    a.path < b.path ? -1 : Number(a.path > b.path)
  );
};

/**
 * A write's files, worked out once per write: its commits never change.
 *
 * @param {DiffDeps} deps - git, paths and the node id
 * @param {DiffProject} project - The write's project
 * @param {SourceWrite} write - The write
 * @returns {Promise<WriteFile[]>} The files
 */
export const writeFiles = async (deps, project, write) => {
  const key = `${write.id}:${write.headCommit}`;
  const cached = cache.get(key);

  if (cached) {
    return cached;
  }

  const plain = await plainGitDir(deps, project);

  await assertCommits(deps, plain, write);
  const files = await listFiles(deps, plain, write);

  cache.set(key, files);

  if (cache.size > DIFF_CACHE_WRITES) {
    const [oldest] = cache.keys();

    cache.delete(/** @type {string} */ (oldest));
  }

  return files;
};

/**
 * The size of a path's blob at a commit, 0 where it does not exist.
 *
 * @param {DiffDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {string} commit - The commit
 * @param {string} path - The path
 * @returns {Promise<number>} Its size in bytes
 */
const blobSize = async (deps, plain, commit, path) => {
  const listed = await runPlain(deps, plain, [
    'ls-tree',
    '-l',
    '-z',
    commit,
    '--',
    path,
  ]);
  const size = listed.split('\t')[0]?.trim().split(/\s+/u)[3];

  return Number(size) || 0;
};

/**
 * Cuts a patch to `MAX_PATCH_BYTES`, at the end of a line.
 *
 * @param {string} patch - The patch
 * @returns {{ patch: string, truncated: boolean }} It, cut when too long
 */
const capPatch = patch => {
  const bytes = Buffer.from(patch, 'utf8');

  if (bytes.length <= MAX_PATCH_BYTES) {
    return { patch, truncated: false };
  }

  const head = bytes.subarray(0, MAX_PATCH_BYTES);
  const end = head.lastIndexOf(0x0a);

  return {
    patch: head.subarray(0, end + 1).toString('utf8'),
    truncated: true,
  };
};

/**
 * The unified diff of one of a write's files. The path must be one the
 * write changes, exactly; any other is not found. A rename's diff covers
 * both of its paths.
 *
 * @param {DiffDeps} deps - git, paths and the node id
 * @param {DiffProject} project - The write's project
 * @param {SourceWrite} write - The write
 * @param {string} path - The path
 * @returns {Promise<FileDiff>} The diff
 */
export const fileDiff = async (deps, project, write, path) => {
  const change = write.changes.find(item => item.path === path);

  if (!change) {
    throw notFound(`write ${write.id} changes no file ${path}`);
  }

  const files = await writeFiles(deps, project, write);
  const plain = await plainGitDir(deps, project);
  const file = files.find(item => item.path === path);
  const rename = file?.status === 'rename' ? file : null;
  /** @type {WriteFile['status']} */
  const status = rename ? 'rename' : change.action;
  const paths = rename
    ? [/** @type {string} */ (rename.oldPath), path]
    : [path];
  const sizes = await Promise.all([
    blobSize(deps, plain, write.baseCommit, paths[0] ?? path),
    blobSize(deps, plain, write.headCommit, path),
  ]);
  const described = {
    path,
    status,
    ...(rename && { oldPath: rename.oldPath }),
  };

  if (sizes[0] + sizes[1] > MAX_DIFF_INPUT_BYTES) {
    return {
      ...described,
      binary: file?.binary ?? false,
      truncated: true,
      patch: '',
    };
  }

  const raw = await runPlain(deps, plain, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    rename ? '-M' : '--no-renames',
    write.baseCommit,
    write.headCommit,
    '--',
    ...paths,
  ]);
  const binary = /^Binary files .* differ$/mu.test(raw) || raw.includes('\0');

  if (binary) {
    return { ...described, binary: true, truncated: false, patch: '' };
  }

  const markdown = await markdownPreview(args => runPlain(deps, plain, args), {
    path,
    commit: status === 'delete' ? write.baseCommit : write.headCommit,
    size: sizes[Number(status !== 'delete')],
  });
  return {
    ...described,
    binary: false,
    ...capPatch(raw),
    markdown,
  };
};
