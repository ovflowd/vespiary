import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';

import { MAX_DIFF_INPUT_BYTES, MAX_PATCH_BYTES } from './constants.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { SourceGit } from '#sources/types.d.ts' */

/**
 * @typedef {object} RangeDeps
 * @property {Pick<SourceGit, 'run' | 'probe'>} git - Runs git
 * @property {Pick<Paths, 'home'>} paths - Where the diff repositories are
 */

/**
 * @typedef {object} Range
 * @property {string} base - The commit to compare from
 * @property {string} head - The commit to compare to
 */

/**
 * @typedef {object} ChangedFile
 * @property {string} path - The path, the new one for a rename
 * @property {'add' | 'modify' | 'delete' | 'rename'} status - What happens
 * to it
 * @property {string} [oldPath] - The path a rename moves it from
 * @property {number} additions - Lines added, 0 for a binary file
 * @property {number} deletions - Lines removed, 0 for a binary file
 * @property {boolean} binary - Whether git compares it as binary
 */

/**
 * @typedef {object} FilePatch
 * @property {boolean} binary - Whether git compares it as binary
 * @property {boolean} truncated - Whether the patch was cut, or left out
 * for a file too large to compare
 * @property {string} patch - The unified diff, empty for a binary file
 */

// Diffs run in a bare repository of their own that borrows a repository's
// objects. It sits in a 0700 directory of the daemon's, outside the git dir an
// isolated agent can add files to: its refs, attributes and config are only
// the daemon's.
const DIFFS_DIR = 'diffs';

// No system or global config, no attributes file, no replace refs: what git
// shows depends only on the two commits. Contents a partial clone left out are
// an error, never a fetch.
export const PLAIN_ENV = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
});

/** Statuses of `git diff --raw`; every other one changes a file in place. */
const STATUSES = Object.freeze(
  /** @type {Record<string, ChangedFile['status']>} */ ({
    A: 'add',
    D: 'delete',
    R: 'rename',
  })
);

/** @type {Map<string, { objects: string, made: Promise<string> }>} */
const plainDirs = new Map();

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
 * its `alternates` at the objects.
 *
 * @param {RangeDeps} deps - git and paths
 * @param {string} id - The project's id, which names its diff repository
 * @param {string} objects - The objects folder it borrows
 * @returns {Promise<string>} Its git directory
 */
const makePlain = async (deps, id, objects) => {
  const root = join(deps.paths.home, DIFFS_DIR);

  await ensurePrivateDir(root);
  const plain = join(root, id);
  const fresh = await ensurePrivateDir(plain);
  const head = await lstatOrNull(join(plain, 'HEAD'));

  if (fresh || !head?.isFile()) {
    await deps.git.run(['init', '--bare', '--quiet', '--template=', plain], {
      cwd: root,
      env: PLAIN_ENV,
    });
  }

  const alternates = join(plain, 'objects', 'info', 'alternates');
  const current = await lstatOrNull(alternates);
  let text = null;

  if (current?.isFile()) {
    text = await readFile(alternates, 'utf8');
  }

  if (text !== `${objects}\n`) {
    await writeFileAtomic(alternates, `${objects}\n`);
  }

  return plain;
};

/**
 * Drops a diff repository from the cache if making it failed, so the next
 * request tries again.
 *
 * @param {string} id - The project's id
 * @param {Promise<string>} made - Making it
 * @returns {Promise<void>}
 */
const forgetOnFailure = async (id, made) => {
  try {
    await made;
  } catch {
    plainDirs.delete(id);
  }
};

/**
 * A project's diff repository: a bare repository holding nothing of its own
 * that reads another's objects through `alternates`. Made once per project,
 * and again when its objects are somewhere else.
 *
 * @param {RangeDeps} deps - git and paths
 * @param {string} id - The project's id, which names its diff repository
 * @param {string} objects - The objects folder it borrows
 * @returns {Promise<string>} Its git directory
 */
export const plainGitDir = (deps, id, objects) => {
  const known = plainDirs.get(id);

  if (known?.objects === objects) {
    return known.made;
  }

  const made = makePlain(deps, id, objects);

  plainDirs.set(id, { objects, made });
  forgetOnFailure(id, made);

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
 * @param {RangeDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {string[]} args - The command and its arguments
 * @returns {Promise<string>} git's stdout
 */
export const runPlain = (deps, plain, args) =>
  deps.git.run(plainArgs(plain, args), { cwd: plain, env: PLAIN_ENV });

/**
 * Runs git in the diff repository where a failure is an answer.
 *
 * @param {RangeDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {string[]} args - The command and its arguments
 * @returns {Promise<string | null>} git's stdout, or null on failure
 */
export const probePlain = (deps, plain, args) =>
  deps.git.probe(plainArgs(plain, args), { cwd: plain, env: PLAIN_ENV });

/**
 * Whether a commit is among the borrowed objects.
 *
 * @param {RangeDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {string} commit - The commit
 * @returns {Promise<boolean>} True when it is
 */
export const hasCommit = async (deps, plain, commit) => {
  const found = await probePlain(deps, plain, [
    'cat-file',
    '-e',
    `${commit}^{commit}`,
  ]);

  return found !== null;
};

/**
 * Compares two commits, without the programs a repository can configure.
 *
 * @param {RangeDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {Range & { paths?: string[] }} range - The commits, and the only
 * paths to compare
 * @param {string[]} options - How `git diff` shows them
 * @returns {Promise<string>} git's stdout
 */
export const diffRange = (deps, plain, { base, head, paths = [] }, options) =>
  runPlain(deps, plain, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    ...options,
    base,
    head,
    '--',
    ...paths,
  ]);

/**
 * The files a range changes, by path, a move as one rename.
 *
 * @param {RangeDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {Range} range - The commits
 * @returns {Promise<ChangedFile[]>} The files
 */
export const changedFiles = async (deps, plain, range) => {
  const options = ['--raw', '--numstat', '-z', '-M'];
  const out = await diffRange(deps, plain, range, options);
  const fields = out.split('\0');
  /** @type {Map<string, ChangedFile['status']>} */
  const statuses = new Map();
  let i = 0;

  // git prints every `--raw` record, which starts with a colon and ends with
  // its status and paths, before the first `--numstat` one.
  while (fields[i]?.startsWith(':')) {
    const status = STATUSES[fields[i]?.split(' ')[4]?.[0] ?? ''] ?? 'modify';

    i += status === 'rename' ? 3 : 2;
    statuses.set(fields[i - 1] ?? '', status);
  }

  return parseNumstat(fields.slice(i).join('\0')).map(entry => ({
    ...entry,
    status: statuses.get(entry.path) ?? 'modify',
  }));
};

/**
 * The size of a path's blob at a commit, 0 where it does not exist.
 *
 * @param {RangeDeps} deps - git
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
 * The unified diff of one file of a range. A rename's diff covers both of its
 * paths. Whether the file is binary is the caller's to say, from `--numstat`:
 * a line of the patch can read as if git said so. One byte makes a file binary
 * to git, so who has to see all of it asks for it as text too.
 *
 * @param {RangeDeps} deps - git
 * @param {string} plain - The diff repository
 * @param {Range} range - The commits
 * @param {Pick<ChangedFile, 'path' | 'oldPath' | 'binary'> & { mask?: (text: string) => string, asText?: boolean }}
 * file - One of the range's files, what hides secrets in its patch before it is
 * cut, and whether a binary one gets a patch
 * @returns {Promise<FilePatch & { sizes: number[] }>} The diff, and the file's
 * size at each commit
 */
export const filePatch = async (deps, plain, range, file) => {
  const { path, oldPath, binary, mask, asText } = file;
  const sizes = await Promise.all([
    blobSize(deps, plain, range.base, oldPath ?? path),
    blobSize(deps, plain, range.head, path),
  ]);

  if (sizes[0] + sizes[1] > MAX_DIFF_INPUT_BYTES) {
    return { binary, truncated: true, patch: '', sizes };
  }

  if (binary && !asText) {
    return { binary, truncated: false, patch: '', sizes };
  }

  const paths = oldPath === undefined ? [path] : [oldPath, path];
  // The old path can now be a folder, whose files would come before this one
  // and leave it out of a patch that is cut.
  const raw = await diffRange(deps, plain, { ...range, paths }, [
    '--no-color',
    ...(binary ? ['--text'] : []),
    ...(oldPath === undefined
      ? ['--no-renames']
      : ['-M', `--rotate-to=${path}`]),
  ]);
  // Those files have no size limit, and a mask fails on words of over 5 MB.
  const patch = raw.slice(0, MAX_DIFF_INPUT_BYTES);

  return { binary, ...capPatch(mask ? mask(patch) : patch), sizes };
};
