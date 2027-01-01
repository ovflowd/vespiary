import { statSync } from 'node:fs';

import { JOURNAL_MAX_BYTES, JOURNAL_RETRY_MS } from './constants.mjs';
import { sqliteFiles } from './sqlite-files.mjs';

/** @import { DatabaseSync } from 'node:sqlite' */

/**
 * Writes the journal into the database and empties it. That waits for reads
 * under way, up to the connection's timeout, but not for new ones: they need
 * nothing of the journal once all of it is written.
 *
 * @param {DatabaseSync} db - The writing connection
 * @returns {boolean} False when a read held it up for too long
 */
const emptyJournal = db => {
  try {
    return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0;
  } catch {
    // A full disk, for one. What was saved is safe in the journal.
    return false;
  }
};

/**
 * Keeps the journal (-wal) of a database from growing without end. SQLite
 * starts it again only in a moment when no thread reads, and searches that
 * follow one another leave none.
 *
 * @param {DatabaseSync} db - The writing connection
 * @param {string} path - The database file, or `:memory:`
 * @param {number} [maxBytes] - The size from which it is emptied
 * @returns {() => void} Looks at its size; to call after a write, outside a
 * transaction
 */
export const createJournalLimit = (db, path, maxBytes = JOURNAL_MAX_BYTES) => {
  const [, journal] = sqliteFiles(path);
  let notBefore = 0;

  return () => {
    // By path: a descriptor of ours on it would drop SQLite's locks.
    const { size = 0 } = statSync(journal, { throwIfNoEntry: false }) ?? {};

    if (size <= maxBytes || performance.now() < notBefore) {
      return;
    }

    if (!emptyJournal(db)) {
      notBefore = performance.now() + JOURNAL_RETRY_MS;
    }
  };
};
