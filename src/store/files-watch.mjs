/** @import { Logger } from 'pino' */
/** @import { Store, StoreFileHealth } from './types.d.ts' */

/**
 * @typedef {object} StoreFilesProblem
 * @property {'fail' | 'warn'} level - `fail` when writes are being lost
 * @property {string} text - What is wrong and what to do
 */

/**
 * What is wrong with the daemon's hold on its SQLite files, worst first.
 *
 * @param {StoreFileHealth} files - The deleted and unlocked files
 * @returns {StoreFilesProblem | null} The problem, or null when there is none
 */
export const storeFilesProblem = files => {
  if (files.deleted.length > 0) {
    return {
      level: 'fail',
      text: `the daemon still writes to ${files.deleted.join(', ')}, deleted under it: what it wrote there is lost unless it stops cleanly. Stop every other program that opened the database, then restart the daemon`,
    };
  }

  if (files.unlocked.length > 0) {
    return {
      level: 'warn',
      text: `the daemon holds no SQLite lock on ${files.unlocked.join(', ')}: another program that opens the database can crash the daemon or delete its write-ahead log. Restart the daemon, and copy the database only with vespiary backup`,
    };
  }

  return null;
};

/**
 * One check of the daemon's hold on its store's files, for the start and a
 * timer: it logs an error when a file loses SQLite's lock or is deleted under
 * it, once per change, since neither mends itself before a restart.
 *
 * @param {Store} store - The store
 * @param {Logger} log - The daemon's log
 * @returns {() => Promise<void>} Runs one check
 */
export const createStoreFilesWatch = (store, log) => {
  let reported = '';

  return async () => {
    const files = await store.inspectFiles();
    const problem = files ? storeFilesProblem(files) : null;
    const text = problem?.text ?? '';

    if (problem && files && text !== reported) {
      log.error({ deleted: files.deleted, unlocked: files.unlocked }, text);
    }

    reported = text;
  };
};
