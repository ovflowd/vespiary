import { mkdtempDisposable, open, readlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * File sharing rejects redirected directories and Windows short names.
 * Resolve the system temp parent before creating a home or shared root.
 *
 * @param {string} prefix - Fixture directory prefix
 * @returns {ReturnType<typeof mkdtempDisposable>} Disposable directory
 */
export const tempDirectory = async prefix => {
  const parent = await realpath(tmpdir());
  return mkdtempDisposable(join(parent, prefix));
};

// macOS has 104 bytes for sun_path and Linux 108, both with the closing NUL.
const MAX_SOCKET_BYTES = 103;

// A review job's `/tmp` is read-only, but its `/dev` is its own.
const SHORT_PARENTS = ['/tmp', '/var/tmp', '/dev/shm'];

/**
 * A private directory whose real path leaves room for a socket, for what
 * cannot use an alias: the root checks, and the Git jail, which has no /proc.
 * It is below TMPDIR where that fits, else in a system temp folder.
 *
 * @param {string} prefix - Fixture directory prefix
 * @param {string} name - The longest path of a socket in the directory
 * @returns {ReturnType<typeof mkdtempDisposable>} Disposable directory
 */
export const socketDirectory = async (prefix, name) => {
  const failures = [];
  for (const folder of [tmpdir(), ...SHORT_PARENTS]) {
    try {
      const parent = await realpath(folder);
      // mkdtemp adds six characters to the prefix.
      const longest = join(parent, `${prefix}XXXXXX`, name);
      if (Buffer.byteLength(longest) <= MAX_SOCKET_BYTES) {
        return await mkdtempDisposable(join(parent, prefix));
      }
      failures.push(`${parent}: too long`);
    } catch (error) {
      failures.push(/** @type {Error} */ (error).message);
    }
  }
  throw new Error(
    `no writable folder is short enough for a socket: ${failures.join('; ')}`
  );
};

/**
 * Keep the owner's descriptor open while descendants use its short path.
 * @param {string} path - Private scratch directory
 * @param {AsyncDisposableStack} resources - Owner of the directory handle
 * @returns {Promise<string>}
 */
export async function shortDirectory(path, resources) {
  if (process.platform !== 'linux' || Buffer.byteLength(path) <= 32) {
    return path;
  }
  const directory = await open(path);
  resources.use(directory);
  // The procfs PID can differ from process.pid inside a PID namespace.
  const pid = await readlink('/proc/self');
  const alias = join('/proc', pid, 'fd', String(directory.fd));
  const target = await realpath(alias);
  const canonical = await realpath(path);
  if (target !== canonical) {
    throw new Error('Scratch directory alias mismatch');
  }
  return alias;
}
