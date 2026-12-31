/**
 * The encrypted backups Vespiary keeps: the ones made or uploaded from the
 * dashboard, and the copies a move, an undo or a restore keeps.
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { syncDir } from '#core/atomic-write.mjs';
import { notFound } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { VERSION } from '#core/version.mjs';

import { inspectBackup, sealFile } from './backup-seal.mjs';

/** @import { BackupEntry, BackupKey } from './types.d.ts' */

/** The folder in the data directory. */
export const BACKUPS_DIR = 'backups';

export const BACKUP_SUFFIX = '.vbak';

const ID = /^[a-z0-9][a-z0-9-]{0,100}$/i;

/**
 * @param {string} home - The data directory
 * @param {string} kind - Such as `backup` or `before-restore`
 * @param {number} [now] - The time
 * @returns {Promise<{ id: string, path: string }>} Where a new one goes, in a
 * folder only the daemon's user reads
 */
export const newBackup = async (home, kind, now = Date.now()) => {
  const folder = join(home, BACKUPS_DIR);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const stamp = new Date(now).toISOString().replaceAll(/[-:]|\.\d+/g, '');
  const id = `${kind}-${stamp}-${randomBytes(3).toString('hex')}`;

  return { id, path: join(folder, `${id}${BACKUP_SUFFIX}`) };
};

/**
 * Encrypts a file into a path that holds it only once it is whole.
 *
 * @param {string} plain - The plain file
 * @param {string} path - Where the backup goes
 * @param {{ key: BackupKey, at?: number }} options - The key and the time
 * @returns {Promise<{ size: number, sha256: string }>} What was written
 */
export const sealTo = async (plain, path, { key, at = Date.now() }) => {
  const part = `${path}.part`;
  await rm(part, { force: true });

  try {
    const made = await sealFile(plain, part, {
      key: key.key,
      at,
      version: VERSION,
    });
    await rename(part, path);
    await syncDir(join(path, '..'));

    return made;
  } finally {
    await rm(part, { force: true });
  }
};

/**
 * @param {string} path - A file of the folder
 * @param {string} id - Its id
 * @returns {Promise<BackupEntry | null>} What its header says, or null when it
 * is gone or no backup
 */
export const entryOf = async (path, id) => {
  try {
    const info = await lstat(path);

    if (!info.isFile()) {
      return null;
    }

    const { header } = await inspectBackup(path);

    return (
      header && {
        id,
        at: header.at,
        size: info.size,
        keyId: header.keyId,
        version: header.version,
      }
    );
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * @param {string} home - The data directory
 * @returns {Promise<BackupEntry[]>} Every backup, newest first
 */
export const listBackups = async home => {
  const folder = join(home, BACKUPS_DIR);
  /** @type {string[]} */
  let names = [];

  try {
    names = await readdir(folder);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }

  /** @type {BackupEntry[]} */
  const entries = [];

  for (const name of names) {
    const id = name.slice(0, -BACKUP_SUFFIX.length);

    if (name.endsWith(BACKUP_SUFFIX) && ID.test(id)) {
      const entry = await entryOf(join(folder, name), id);

      if (entry) {
        entries.push(entry);
      }
    }
  }

  return entries.toSorted((a, b) => b.at - a.at || b.id.localeCompare(a.id));
};

/**
 * @param {string} home - The data directory
 * @param {string} id - A backup's id, from a request
 * @returns {Promise<{ path: string, entry: BackupEntry }>} It
 */
export const findBackup = async (home, id) => {
  if (!ID.test(id)) {
    throw notFound('there is no backup of this name');
  }

  const path = join(home, BACKUPS_DIR, `${id}${BACKUP_SUFFIX}`);
  const entry = await entryOf(path, id);

  if (!entry) {
    throw notFound(`there is no backup ${id}`);
  }

  return { path, entry };
};
