import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

import { JOURNAL_RETRY_MS, SQLITE_BUSY_TIMEOUT_MS } from '../constants.mjs';
import { createJournalLimit } from '../sqlite-journal.mjs';
import { createThreadQueries, startSqliteThread } from '../sqlite-thread.mjs';

const MB = 1024 ** 2;
const LIMIT = 6 * MB;
/** Reads the table, then keeps its place in the journal for some 20 ms. */
const READ =
  'WITH RECURSIVE n(x) AS (SELECT count(*) FROM t UNION ALL SELECT x + 1 FROM n WHERE x < 200000) SELECT count(*) AS n FROM n';
/** One write of 100 KB. */
const WRITE = 'INSERT INTO t VALUES (randomblob(100000))';

describe('the journal of a SQLite store', () => {
  /** @type {Awaited<ReturnType<typeof tempDirectory>>} */
  let dir;
  /** @type {string} */
  let path;
  /** @type {DatabaseSync} */
  let db;

  beforeEach(async () => {
    dir = await tempDirectory('vsp-journal-');
    path = join(dir.path, 'test.db');
    db = new DatabaseSync(path, { timeout: SQLITE_BUSY_TIMEOUT_MS });
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v)');
    db.exec(`${WRITE}; ${WRITE}; ${WRITE}`);
  });
  afterEach(async () => {
    db.close();
    await dir[Symbol.asyncDispose]();
  });

  /** @returns {Promise<number>} Its size in bytes */
  const journalSize = async () => {
    const { size } = await stat(`${path}-wal`);

    return size;
  };

  it('stays small while reads follow one another without a pause', async () => {
    const reader = startSqliteThread({ path, readOnly: true });
    const { get } = createThreadQueries(reader.ask);
    const limit = createJournalLimit(db, path, LIMIT);
    const stop = new AbortController();
    let largest = 0;

    // Two at a time, so the next one is there when one ends.
    const reading = Promise.all(
      [1, 2].map(async () => {
        while (!stop.signal.aborted) {
          await get(READ);
        }
      })
    );

    try {
      for (let i = 0; i < 200; i += 1) {
        db.exec(WRITE);
        limit();
        const size = await journalSize();
        largest = Math.max(largest, size);
      }
    } finally {
      stop.abort();
      await reading;
      await reader.close();
    }

    assert.ok(largest < LIMIT + MB, `it grew to ${largest / MB} MB`);
  });

  it('is left alone for a while when a long read holds it up, and saving goes on', async t => {
    const { performance } = globalThis;
    const reader = new DatabaseSync(path, { readOnly: true });
    const rows = reader.prepare('SELECT v FROM t').iterate();
    const limit = createJournalLimit(db, path, MB);
    rows.next();
    db.exec('PRAGMA busy_timeout = 50');
    db.exec(`${WRITE};`.repeat(12));

    limit();
    const held = await journalSize();
    assert.ok(held > MB);

    // Not tried again at once: that would hold up each write.
    rows.return?.();
    limit();
    const still = await journalSize();
    assert.equal(still, held);

    const later = performance.now() + JOURNAL_RETRY_MS;
    t.mock.method(performance, 'now', () => later);
    db.exec(WRITE);
    limit();
    const emptied = await journalSize();
    reader.close();

    assert.equal(emptied, 0);
  });
});
