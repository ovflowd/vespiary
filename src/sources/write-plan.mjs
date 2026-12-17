import { randomBytes } from 'node:crypto';

/** @import { RemoteStat, WriteOp } from './types.d.ts' */

/**
 * The folders a set of files lives in, parents before children.
 *
 * @param {string[]} paths - Relative file paths
 * @returns {string[]} Every folder above them
 */
export const parentFolders = paths => {
  const folders = new Set();

  for (const path of paths) {
    const parts = path.split('/').slice(0, -1);

    for (let depth = 1; depth <= parts.length; depth++) {
      folders.add(parts.slice(0, depth).join('/'));
    }
  }

  return [...folders].toSorted(
    (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b)
  );
};

/**
 * A temporary name beside a target, renamed into place once written, so a
 * reader never sees half a file.
 *
 * @param {string} path - The target's relative path
 * @returns {string} The temporary path
 */
const temporaryName = path =>
  `${path}.vespiary-${randomBytes(6).toString('hex')}.tmp`;

/**
 * The puts of a write, each with its temporary name, and its deletes.
 *
 * @param {WriteOp[]} ops - The puts and deletes
 * @returns {{ puts: (WriteOp & { tmp: string })[], deletes: WriteOp[] }}
 * The puts with a temporary relative path, and the deletes
 */
export const planWrite = ops => ({
  puts: ops
    .filter(entry => entry.action === 'put')
    .map(entry => ({ ...entry, tmp: temporaryName(entry.path) })),
  deletes: ops.filter(entry => entry.action === 'delete'),
});

/**
 * A mode as chmod takes it, in octal.
 *
 * @param {number} mode - The permission bits
 * @returns {string} The octal mode
 */
export const octal = mode => (mode & 0o777).toString(8).padStart(3, '0');

/**
 * The folder a relative path is in, '' at the root.
 *
 * @param {string} path - A relative path
 * @returns {string} Its folder
 */
export const folderOf = path => path.split('/').slice(0, -1).join('/');

/**
 * The stats of the asked paths, out of everything seen.
 *
 * @param {Map<string, RemoteStat>} seen - Stats by relative path
 * @param {string[]} paths - The paths asked for
 * @returns {Map<string, RemoteStat>} The asked paths that exist
 */
export const pick = (seen, paths) => {
  /** @type {Map<string, RemoteStat>} */
  const found = new Map();

  for (const path of paths) {
    const stat = seen.get(path);

    if (stat) {
      found.set(path, stat);
    }
  }

  return found;
};
