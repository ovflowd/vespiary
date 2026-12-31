import { join } from 'node:path';

import { conflict, notFound } from '#core/errors.mjs';
import {
  diffRange,
  filePatch,
  hasCommit,
  parseNumstat,
  plainGitDir,
  runPlain,
} from '#git/range-diff.mjs';

import { DIFF_CACHE_WRITES } from './constants.mjs';
import { markdownPreview } from './markdown-preview.mjs';

export { parseNumstat } from '#git/range-diff.mjs';

/** @import { ChangedFile, FilePatch } from '#git/range-diff.mjs' */
/** @import { FileChange, SourcesDeps, SourceWrite } from './types.d.ts' */

/** @typedef {Pick<SourcesDeps, 'git' | 'paths' | 'nodeId'>} DiffDeps */

/**
 * @typedef {object} DiffProject
 * @property {string} id - The project's id, which names its diff repository
 * @property {string} name - Its name, which names its snapshot repository
 */

/**
 * @typedef {object} WrittenFile
 * @property {string} path - The path asked for
 * @property {ChangedFile['status']} status - What happens to it
 * @property {string} [oldPath] - The path a rename moves it from
 * @property {{source: string, truncated: boolean}} [markdown] - A bounded Markdown file preview
 */

/** @typedef {WrittenFile & FilePatch} FileDiff */

/** @type {Map<string, ChangedFile[]>} */
const cache = new Map();

/**
 * The diff repository of a write's project, which borrows its snapshot's
 * objects: the snapshot's own `info/attributes` unsets `diff` for every path,
 * so git there calls every file binary.
 *
 * @param {DiffDeps} deps - git and paths
 * @param {DiffProject} project - The project
 * @returns {Promise<string>} Its git directory
 */
const snapshotDiffs = (deps, project) =>
  plainGitDir(
    deps,
    project.id,
    join(deps.paths.repo(project.name), '.git', 'objects')
  );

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
    const found = await hasCommit(deps, plain, commit);

    if (!found) {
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
 * @returns {Promise<ChangedFile[]>} The files, by path
 */
const listFiles = async (deps, plain, write) => {
  /** @type {Map<string, FileChange['action']>} */
  const actions = new Map(
    write.changes.map(change => [change.path, change.action])
  );
  const range = { base: write.baseCommit, head: write.headCommit };
  const pairs = await diffRange(deps, plain, range, ['--numstat', '-z', '-M']);
  const renamed = parseNumstat(pairs);
  /** @type {Map<string, ChangedFile>} */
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
    const raw = await diffRange(deps, plain, range, [
      '--numstat',
      '-z',
      '--no-renames',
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
 * @returns {Promise<ChangedFile[]>} The files
 */
export const writeFiles = async (deps, project, write) => {
  const key = `${write.id}:${write.headCommit}`;
  const cached = cache.get(key);

  if (cached) {
    return cached;
  }

  const plain = await snapshotDiffs(deps, project);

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
 * The unified diff of one of a write's files. The path must be one the
 * write changes, exactly; any other is not found. A rename's diff covers
 * both of its paths. Whether the file is binary comes from `--numstat`: a
 * line of the patch can read as if git said so.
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
  const plain = await snapshotDiffs(deps, project);
  const file = files.find(item => item.path === path);
  const oldPath = file?.status === 'rename' ? file.oldPath : undefined;
  /** @type {ChangedFile['status']} */
  const status = oldPath === undefined ? change.action : 'rename';
  const range = { base: write.baseCommit, head: write.headCommit };
  let binary = file?.binary;

  // The old path of a rename is not listed on its own.
  if (binary === undefined) {
    const raw = await diffRange(deps, plain, { ...range, paths: [path] }, [
      '--numstat',
      '-z',
      '--no-renames',
    ]);

    binary = parseNumstat(raw).some(item => item.path === path && item.binary);
  }

  const { sizes, ...shown } = await filePatch(deps, plain, range, {
    path,
    oldPath,
    binary,
  });
  const described = {
    path,
    status,
    ...(oldPath !== undefined && { oldPath }),
    ...shown,
  };

  if (shown.binary || (shown.truncated && !shown.patch)) {
    return described;
  }

  const markdown = await markdownPreview(args => runPlain(deps, plain, args), {
    path,
    commit: status === 'delete' ? write.baseCommit : write.headCommit,
    size: sizes[Number(status !== 'delete')],
  });

  return { ...described, markdown };
};
