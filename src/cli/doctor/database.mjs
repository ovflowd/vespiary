import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { DAY_MS } from '#core/constants.mjs';
import { isNotFound } from '#core/file-entry.mjs';

import { formatBytes } from '../format.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

/** A backup older than this is worth a word. */
const OLD_BACKUP_DAYS = 7;

/** What a move, an undo or a restore leaves beside the database. */
const COPY =
  /(?:\.(?:moved|before-restore|undone)-\d{8}T\d{6}Z(?:-\d+)?|^before-restore-\d{8}T\d{6}Z(?:-\d+)?\.db)$/;

/**
 * The database, its version and how old the last backup is. No check from an
 * older daemon.
 *
 * @param {any} status - `GET /status`
 * @param {number} [now] - The time
 * @returns {Check | null} The check, or null
 */
export const databaseCheck = (status, now = Date.now()) => {
  const store = status?.store;

  if (store?.backupAt === undefined) {
    return null;
  }

  const name = store.driver === 'postgres' ? 'PostgreSQL' : 'SQLite';
  const days =
    store.backupAt === null
      ? null
      : Math.floor((now - store.backupAt) / DAY_MS);
  const backup =
    days === null
      ? 'never backed up: vespiary backup <file>'
      : `last backup ${days} day(s) ago`;

  return {
    id: 'database',
    label: 'database',
    status: days === null || days > OLD_BACKUP_DAYS ? 'warn' : 'ok',
    detail: `${name} ${store.version}, ${backup}`,
  };
};

/**
 * The copies in a folder.
 *
 * @param {string} folder - The folder
 * @returns {Promise<string[]>} Each with its size and date
 */
const copiesIn = async folder => {
  /** @type {string[]} */
  let names;
  try {
    names = await readdir(folder);
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }

    throw error;
  }

  /** @type {string[]} */
  const found = [];
  for (const name of names.filter(entry => COPY.test(entry))) {
    const path = join(folder, name);
    const info = await lstat(path);
    found.push(
      `${path} (${formatBytes(info.size)}, ${info.mtime.toISOString().slice(0, 10)})`
    );
  }

  return found;
};

/**
 * Names the old databases that moves and restores kept. They hold everything
 * the database held, until somebody deletes them.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {Promise<Check | null>} The check, or null without copies
 */
export const oldDatabasesCheck = async ({ home, store }) => {
  const folders = new Set([home]);

  if (store.driver === 'sqlite') {
    folders.add(dirname(String(store.url)));
  }

  /** @type {string[]} */
  const copies = [];
  for (const folder of folders) {
    const found = await copiesIn(folder);
    copies.push(...found);
  }

  return copies.length === 0
    ? null
    : {
        id: 'old-databases',
        label: 'old databases',
        status: 'ok',
        detail: `kept from before a move or a restore, delete them when you no longer need them: ${copies.join(', ')}`,
      };
};
