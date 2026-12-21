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

/**
 * Keep the owner's descriptor open while descendants use its short path.
 * @param {string} path - Private scratch directory
 * @param {AsyncDisposableStack} resources - Owner of the directory handle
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
