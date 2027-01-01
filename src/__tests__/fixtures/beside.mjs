import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

/** `SQLITE_BUSY`: another connection holds the lock. */
const BUSY = 5;
const WAIT_MS = 10;
const TRIES = 1000;

/**
 * Runs `work` on a connection of its own to the database of a running daemon.
 * A transaction of the daemon's goes on only while this thread is free, so the
 * lock is waited for between two tries, never inside SQLite.
 *
 * @template T
 * @param {string} path - The database file
 * @param {(db: DatabaseSync) => T} work - Reads, or one statement that writes
 * @returns {Promise<T>} What `work` returned
 */
export const besideDaemon = async (path, work) => {
  for (let tried = 1; ; tried += 1) {
    const db = new DatabaseSync(path, { timeout: 0 });

    try {
      return work(db);
    } catch (error) {
      if (/** @type {any} */ (error).errcode !== BUSY || tried === TRIES) {
        throw error;
      }
    } finally {
      db.close();
    }

    await sleep(WAIT_MS);
  }
};
