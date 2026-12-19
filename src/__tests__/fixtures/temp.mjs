import { mkdtempDisposable, realpath } from 'node:fs/promises';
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
