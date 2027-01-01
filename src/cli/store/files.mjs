/**
 * Puts databases in place so that a stop at any point, kill -9 included,
 * leaves a database or a note at the path in use, never nothing: a daemon
 * that finds nothing makes an empty one.
 */
import { mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { syncDir } from '#core/atomic-write.mjs';
import { invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { ensureBackupKey, readBackupKey } from '#store/backup-key.mjs';
import { sealTo } from '#store/backup-library.mjs';
import { openSealedFile } from '#store/backup-seal.mjs';
import { sqliteFiles } from '#store/sqlite-files.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { OfflineNode } from './types.d.ts' */

/** How the folders under `run/` that hold a plain copy are named. */
export const WORK_DIR = 'restore-';

/** What SQLite applies to the database whose name it has. */
const SIDECARS = ['-wal', '-shm', '-journal'];

/**
 * Renames a database over whatever is at a path, in one step.
 *
 * @param {string} from - The database
 * @param {string} path - Where it goes
 * @returns {Promise<void>}
 */
export const putInPlace = async (from, path) => {
  for (const suffix of SIDECARS) {
    if (pathExistsSync(`${from}${suffix}`)) {
      await rename(`${from}${suffix}`, `${path}${suffix}`);
    }
  }

  await rename(from, path);
  await syncDir(dirname(path));
};

/**
 * Removes a database that this run made, with what belongs to it.
 *
 * @param {string} path - The database
 * @returns {Promise<void>}
 */
export const removeDatabase = async path => {
  for (const file of [...sqliteFiles(path), `${path}-journal`]) {
    await rm(file, { force: true });
  }
};

/**
 * Makes a new empty file that only the owner may read, for a database that
 * SQLite then fills.
 *
 * @param {string} path - The file, which must not exist
 * @returns {Promise<void>}
 */
export const createPrivateFile = async path => {
  await using handle = await open(path, 'wx', 0o600);

  await handle.sync();
};

/**
 * Keeps a database as it is now in an encrypted backup. The plain copy that
 * SQLite makes on the way is in a folder under `run/`, gone when this ends.
 *
 * @param {OfflineNode} node - The node
 * @param {Store} store - The database
 * @param {string} dest - Where the backup goes
 * @returns {Promise<void>}
 */
export const sealStore = async ({ config, paths }, store, dest) => {
  const dir = await mkdtemp(join(paths.run, WORK_DIR));

  try {
    const plain = join(dir, 'kept.db');
    await createPrivateFile(plain);
    await store.backup(plain);
    const key = await ensureBackupKey(config.home, Date.now());
    await sealTo(plain, dest, { key });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Opens a database that was kept encrypted, beside where it goes.
 *
 * @param {OfflineNode} node - The node
 * @param {string} sealed - The backup
 * @param {string} dest - The plain file, replaced when one is left there
 * @returns {Promise<void>}
 */
export const unsealTo = async ({ config }, sealed, dest) => {
  const held = await readBackupKey(config.home);

  if (!held) {
    throw invalid(
      `the backup key is missing: put it back to open ${sealed} (vespiary restore ${sealed} --key-file <file>)`
    );
  }

  await rm(dest, { force: true });
  await openSealedFile(sealed, { key: held.key, dest });
};
