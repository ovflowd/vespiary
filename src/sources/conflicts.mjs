import { lstat, readdir } from 'node:fs/promises';

import { HASH_BATCH } from './constants.mjs';
import { foldedKey } from './names.mjs';
import { localPath } from './tar.mjs';
import { transportOf } from './transports.mjs';

/**
 * @import {
 *   ApplyInput,
 *   ExtractReport,
 *   FileChange,
 *   RemoteOp,
 *   RemoteStat,
 *   SourceGit,
 * } from './types.d.ts'
 */

/**
 * Whether a path, or a folder above it, is in `paths`.
 *
 * @param {string} path - A relative path
 * @param {Set<string>} paths - Relative paths
 * @returns {boolean} True when it or an ancestor is listed
 */
export const atOrUnder = (path, paths) => {
  const parts = path.split('/');

  for (let depth = 1; depth <= parts.length; depth++) {
    if (paths.has(parts.slice(0, depth).join('/'))) {
      return true;
    }
  }

  return false;
};

/**
 * The blob id of each path in a commit.
 *
 * @param {SourceGit} git - git
 * @param {string} repoDir - The repository
 * @param {{ commit: string, paths: string[] }} at - The commit and paths
 * @returns {Promise<Map<string, { id: string, mode: string }>>} Path to
 * blob id and git mode, for paths present
 */
export const blobIds = async (git, repoDir, at) => {
  /** @type {Map<string, { id: string, mode: string }>} */
  const ids = new Map();

  for (let i = 0; i < at.paths.length; i += HASH_BATCH) {
    const batch = at.paths.slice(i, i + HASH_BATCH);
    const out = await git.run(['ls-tree', '-z', at.commit, '--', ...batch], {
      cwd: repoDir,
    });

    for (const record of out.split('\0')) {
      const match = /^(\d+) blob ([0-9a-f]+)\t(.+)$/su.exec(record);

      if (match?.[1] && match[2] && match[3]) {
        ids.set(match[3], { id: match[2], mode: match[1] });
      }
    }
  }

  return ids;
};

/**
 * The blob id git would give each local file, with no filter applied.
 *
 * @param {SourceGit} git - git
 * @param {string} repoDir - Any repository (for the object format)
 * @param {string[]} files - Local file paths
 * @returns {Promise<string[]>} The ids, in order
 */
const hashFiles = async (git, repoDir, files) => {
  const ids = [];

  for (let i = 0; i < files.length; i += HASH_BATCH) {
    const out = await git.run(
      ['hash-object', '--no-filters', '--', ...files.slice(i, i + HASH_BATCH)],
      { cwd: repoDir }
    );
    ids.push(...out.trim().split('\n'));
  }

  return ids;
};

/**
 * What each path of a pulled tree is, folders included. The tree was
 * checked: it holds only folders and regular files.
 *
 * @param {string} root - The pulled tree
 * @param {string} [prefix] - The folder to read, '' for the root
 * @param {Map<string, 'dir' | 'file'>} [kinds] - Filled in place
 * @returns {Promise<Map<string, 'dir' | 'file'>>} Each relative path's kind
 */
export const treeKinds = async (root, prefix = '', kinds = new Map()) => {
  const entries = await readdir(prefix ? localPath(root, prefix) : root);

  for (const name of entries) {
    const path = prefix ? `${prefix}/${name}` : name;
    const info = await lstat(localPath(root, path));

    if (info.isDirectory()) {
      kinds.set(path, 'dir');
      await treeKinds(root, path, kinds);
    } else {
      kinds.set(path, 'file');
    }
  }

  return kinds;
};

/**
 * Each folder above a path, then the path itself.
 *
 * @param {string} path - A relative path
 * @returns {string[]} Its prefixes, shortest first
 */
const prefixes = path => {
  const parts = path.split('/');

  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
};

/**
 * The paths that changed on the remote since the snapshot, as far as a fresh
 * pull shows: a file the job touched whose remote content is not what the
 * snapshot holds, or that exists now where the snapshot had none; a path at
 * or under something the pull skipped (a link, a device, an unsafe name); a
 * file the job adds whose name, or a folder's above it, differs only by
 * case or Unicode form from one there, which a case-insensitive server
 * would replace; and a path where a folder now is, or under a file.
 *
 * @param {ApplyInput} input - The repository, the write and git
 * @param {{ tree: string, kinds: Map<string, 'dir' | 'file'>, report: ExtractReport }}
 * pulled - The fresh pull, what each of its paths is, and what it skipped
 * @returns {Promise<string[]>} The conflicting paths
 */
export const pulledConflicts = async (input, { tree, kinds, report }) => {
  const { git, repoDir, write } = input;
  const paths = write.changes.map(change => change.path);
  const before = await blobIds(git, repoDir, {
    commit: write.baseCommit,
    paths,
  });
  const present = paths.filter(path => kinds.get(path) === 'file');
  const now = await hashFiles(
    git,
    repoDir,
    present.map(path => localPath(tree, path))
  );
  const current = new Map(present.map((path, i) => [path, now[i]]));
  const conflicts = new Set(
    paths.filter(path => before.get(path)?.id !== current.get(path))
  );
  const skipped = new Set(report.skipped.map(entry => entry.path));
  const smb = input.remote.kind === 'smb';
  const deleted = new Set(
    write.changes
      .filter(change => change.action === 'delete')
      .map(change => change.path)
  );
  /** @type {Map<string, string>} */
  const folded = new Map();

  for (const path of kinds.keys()) {
    // On a case-sensitive server, renaming a file to another case is a
    // delete and an add that do not clash.
    if (smb || !deleted.has(path)) {
      folded.set(foldedKey(path), path);
    }
  }

  for (const change of write.changes) {
    const above = prefixes(change.path).slice(0, -1);
    const clash =
      atOrUnder(change.path, skipped) ||
      kinds.get(change.path) === 'dir' ||
      above.some(path => kinds.get(path) === 'file') ||
      (change.action !== 'delete' &&
        prefixes(change.path).some(path => {
          const match = folded.get(foldedKey(path));

          return match !== undefined && match !== path;
        }));

    if (clash) {
      conflicts.add(change.path);
    }
  }

  return paths.filter(path => conflicts.has(path));
};

/**
 * What the remote itself says about the paths a write puts, which a pull
 * cannot show: sftp never copies a link, so a link where the job adds a file
 * or a folder (`current -> ../releases/r1`) is invisible in the pull, and a
 * write would go through it. For each file the job adds, the first part of
 * its path the pull does not hold is looked up; anything there is a
 * conflict. Each file the job modifies is looked up for its mode, which the
 * new copy keeps.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @param {{ changes: FileChange[], kinds: Map<string, 'dir' | 'file'>, timeoutMs: number }}
 * write - The changes, what the pull holds and the time allowed
 * @returns {Promise<{ conflicts: string[], modes: Map<string, number> }>}
 * The conflicting paths, and the current mode of each modified file
 */
export const remoteConflicts = async (op, { changes, kinds, timeoutMs }) => {
  /** @type {Map<string, string[]>} */
  const unseen = new Map();
  const modified = [];

  for (const change of changes) {
    if (change.action === 'delete') {
      continue;
    }

    const missing = prefixes(change.path).find(path => !kinds.has(path));

    if (missing !== undefined) {
      unseen.set(missing, [...(unseen.get(missing) ?? []), change.path]);
    } else if (change.action === 'modify') {
      modified.push(change.path);
    }
  }

  const asked = [...unseen.keys(), ...modified];
  /** @type {Map<string, number>} */
  const modes = new Map();

  if (asked.length === 0) {
    return { conflicts: [], modes };
  }

  const stats = await transportOf(op.remote.kind).inspect(op, asked, timeoutMs);

  if (!stats) {
    return { conflicts: [], modes };
  }

  const conflicts = [...unseen]
    .filter(([path]) => stats.has(path))
    .flatMap(([, dependants]) => dependants);

  for (const path of modified) {
    const stat = stats.get(path);

    // The pull just saw a regular file here: anything else, or nothing, is
    // a change on the remote since.
    if (stat?.type === 'file') {
      modes.set(path, stat.mode);
    } else {
      conflicts.push(path);
    }
  }

  return { conflicts, modes };
};
