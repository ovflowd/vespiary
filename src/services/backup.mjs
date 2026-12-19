import { createHash } from 'node:crypto';
import { mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';

import {
  BACKUP_DIR_PREFIX,
  BACKUP_FILE_MODE,
  BACKUP_FILE_NAME,
} from './constants.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { StoreBackup } from './types.d.ts' */

/**
 * Removes the copies earlier backups left in `run/` when the daemon stopped
 * before it sent them.
 *
 * @param {string} run - The home's `run/` folder
 * @returns {Promise<void>}
 */
const removeLeftovers = async run => {
  const names = await readdir(run).catch(() => []);

  for (const name of names) {
    if (name.startsWith(BACKUP_DIR_PREFIX)) {
      await rm(join(run, name), { recursive: true, force: true });
    }
  }
};

/**
 * The size and SHA-256 of an open file, read from its start; the handle stays
 * open.
 *
 * @param {FileHandle} handle - The file
 * @returns {Promise<{ size: number, sha256: string }>} What it holds
 */
const digest = async handle => {
  const hash = createHash('sha256');
  let size = 0;

  for await (const chunk of handle.createReadStream({
    start: 0,
    autoClose: false,
  })) {
    hash.update(chunk);
    size += chunk.length;
  }

  return { size, sha256: hash.digest('hex') };
};

/**
 * Copies the store into a new owner-only file in a folder of its own under
 * `run/`, and returns the handle that created it, so what is read is the
 * file made here and never whatever the path names later.
 *
 * @param {Store} store - The store
 * @param {string} dir - The empty folder the copy goes in
 * @returns {Promise<FileHandle>} The copy, open for reading
 */
const copyInto = async (store, dir) => {
  const file = join(dir, BACKUP_FILE_NAME);
  await using created = new AsyncDisposableStack();
  // VACUUM INTO takes an empty file as new, writes into it, and keeps its mode.
  const opened = await open(file, 'wx+', BACKUP_FILE_MODE);
  const handle = created.use(opened);

  await handle.sync();
  await store.backup(file);
  created.move();

  return handle;
};

/**
 * Backups of a SQLite store, made through the daemon's own connection: no
 * other program may open a live database (store/sqlite-files.mjs says why).
 *
 * @param {{ store: Store, paths: Paths, clock?:{now:()=>number} }} deps - The store and the home's
 * paths
 * @returns {{ create: () => Promise<StoreBackup>, readonly failedAt:number|null }} The service
 */
export const createBackupService = ({ store, paths, clock = Date }) => {
  let busy = false;
  let failedAt = /** @type {number|null} */ (null);

  return {
    /**
     * Last failed copy in this daemon, until the next successful backup.
     * @returns {number|null} Failure time
     */
    get failedAt() {
      return failedAt;
    },
    /**
     * Makes one copy of the store, checked, and returns it open with its
     * size and SHA-256. The file is already deleted from disk: the handle
     * keeps it until the caller closes it, so a copy that is never sent
     * leaves nothing behind. One backup at a time.
     *
     * @returns {Promise<StoreBackup>} The copy
     */
    async create() {
      if (store.driver !== 'sqlite') {
        throw conflict(
          'the store is PostgreSQL: back it up with pg_dump, not through Vespiary'
        );
      }

      if (busy) {
        throw conflict('a backup is already being made');
      }

      busy = true;

      try {
        await removeLeftovers(paths.run);

        const dir = await mkdtemp(join(paths.run, BACKUP_DIR_PREFIX));

        try {
          await using opened = new AsyncDisposableStack();
          const copy = await copyInto(store, dir);
          const handle = opened.use(copy);
          const { size, sha256 } = await digest(handle);

          opened.move();
          failedAt = null;

          return { handle, size, sha256 };
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      } catch (error) {
        failedAt = clock.now();
        throw error;
      } finally {
        busy = false;
      }
    },
  };
};
