import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import * as threads from 'node:worker_threads';

import { hasErrorCode } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { READS_KNOWN, SQLITE_READERS } from '../constants.mjs';
import { inOpenTransaction } from '../open-transactions.mjs';
import { readForPage, readInLine } from '../page-reads.mjs';
import { sqliteFiles } from '../sqlite-files.mjs';

/** @import { WorkerOptions } from 'node:worker_threads' */
/** @import { Queryable, SqliteThreadOptions, Store } from '../types.d.ts' */

const SQLITE_FULL = 13;
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;
const NO_KEY = 787;
/** Spends about 200 ms of a thread, without a table. */
const HEAVY =
  'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3000000) SELECT count(*) AS n FROM n';

/**
 * @typedef {object} Started
 * @property {threads.Worker & { deaf?: boolean }} worker - The thread, deaf
 * when what it is asked is lost
 * @property {WorkerOptions} options - What it was started with
 * @property {any[]} sent - What it was asked
 */

/** @type {Started[]} The threads the stores of a test started */
const started = [];
/** @type {(options: SqliteThreadOptions) => SqliteThreadOptions} */
let change = options => options;

/** Remembers each thread, so a test can end one. */
class WatchedWorker extends threads.Worker {
  /**
   * @param {URL} file - Its program
   * @param {WorkerOptions} options - What it starts with
   */
  constructor(file, options) {
    super(file, { ...options, workerData: change(options.workerData) });
    this.sent = /** @type {any[]} */ ([]);
    /** Whether what it is asked no longer reaches it, as when it hangs. */
    this.deaf = false;
    started.push({ worker: this, options, sent: this.sent });
  }

  /** @param {any} message - What it is asked */
  postMessage(message) {
    this.sent.push(message);

    if (!this.deaf) {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      super.postMessage(message);
    }
  }
}

mock.module('node:worker_threads', {
  namedExports: { ...threads, Worker: WatchedWorker },
});

const { openSqliteStore } = await import('../sqlite.mjs');
const { createHeavyReads } = await import('../sqlite-readers.mjs');
const { createThreadQueries, startSqliteThread } =
  await import('../sqlite-thread.mjs');

afterEach(() => {
  started.length = 0;
  change = options => options;
});

/**
 * Opens a store with reading threads and a table `t`.
 *
 * @param {{ onFailure?: (error: Error) => void, path?: string }} [options] -
 * Who hears of a dead thread, and another database
 * @returns {Promise<{ store: Store, path: string } & AsyncDisposable>} The store
 */
const openStore = async ({ onFailure, path } = {}) => {
  const dir = await tempDirectory('vsp-threads-');
  const file = path ?? join(dir.path, 'test.db');
  const store = openSqliteStore({
    path: file,
    readers: SQLITE_READERS,
    onFailure,
  });

  await store.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v)');

  return {
    store,
    path: file,
    async [Symbol.asyncDispose]() {
      await store.close();
      await dir[Symbol.asyncDispose]();
    },
  };
};

/**
 * @param {Queryable} db - Where to count
 * @returns {Promise<number>} The rows of `t`
 */
const count = async db => {
  const row = await db.get('SELECT count(*) AS n FROM t');

  return row?.n;
};

/**
 * Starts a transaction that wrote one row and waits to go on.
 *
 * @param {Store} store - The store
 * @returns {Promise<{ commit: () => Promise<void> }>} What ends it
 */
const holdTransaction = async store => {
  /** @type {PromiseWithResolvers<void>} */
  const wrote = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers();
  const done = store.tx(async db => {
    await db.run('INSERT INTO t (v) VALUES (1)');
    wrote.resolve();
    await release.promise;
  });

  await wrote.promise;

  return {
    commit() {
      release.resolve();

      return done;
    },
  };
};

/**
 * Whether a promise is still waiting after the threads had time to answer.
 *
 * @param {Promise<unknown>} promise - The promise
 * @returns {Promise<boolean>} True while nothing came
 */
const waits = async promise => {
  const first = await Promise.race([promise, setTimeout(100, 'nothing')]);

  return first === 'nothing';
};

describe('reads of a page', () => {
  it('are answered beside a transaction, from what was saved before it, while other reads wait', async () => {
    await using opened = await openStore();
    const { store } = opened;
    const held = await holdTransaction(store);

    const page = await readForPage(() => count(store));
    const other = count(store);
    const waited = await waits(other);

    assert.equal(page, 0);
    assert.equal(waited, true);

    await held.commit();
    const seen = await other;
    const after = await readForPage(() => count(store));

    assert.equal(seen, 1);
    assert.equal(after, 1);
  });

  it('wait in line like any other in a transaction, once the page is answered, and when more than the page uses them', async () => {
    await using opened = await openStore();
    const { store } = opened;

    const inside = await readForPage(() =>
      store.tx(async db => {
        await db.run('INSERT INTO t (v) VALUES (1)');

        return count(store);
      })
    );

    assert.equal(inside, 1);

    const held = await holdTransaction(store);
    const late = readForPage(end => {
      end();

      return count(store);
    });
    const shared = readForPage(() => readInLine(() => count(store)));
    const lateWaits = await waits(late);
    const sharedWaits = await waits(shared);

    assert.deepEqual([lateWaits, sharedWaits], [true, true]);

    await held.commit();
    const seen = await Promise.all([late, shared]);

    assert.deepEqual(seen, [2, 2]);
  });

  const insert = 'INSERT INTO t (v) VALUES (2)';
  /** @type {[string, (store: Store) => Promise<unknown>][]} */
  const writes = [
    ['a write', store => store.run(insert)],
    ['a write that returns rows', store => store.get(`${insert} RETURNING id`)],
    ['a change', store => store.tx(db => db.run(insert))],
  ];

  for (const [what, write] of writes) {
    it(`see ${what} of the same page, also one nobody waited for`, async () => {
      await using opened = await openStore();
      const { store } = opened;
      const held = await holdTransaction(store);
      /** @type {Promise<unknown>} */
      let written = Promise.resolve();

      const seen = readForPage(() => {
        written = write(store);

        return count(store);
      });
      const waited = await waits(seen);
      await held.commit();
      await written;
      const rows = await seen;

      assert.deepEqual([waited, rows], [true, 2]);
    });
  }

  it('stay beside the writes after a transaction of theirs that only read', async () => {
    await using opened = await openStore();
    const { store } = opened;

    const seen = await readForPage(async () => {
      await store.tx(db => count(db));
      const held = readInLine(() => holdTransaction(store));
      const transaction = await held;
      const rows = await count(store);
      await transaction.commit();

      return rows;
    });

    assert.equal(seen, 0);
  });

  it('leave a write that returns rows to the writer, and SQLite refuses one on a reading thread', async () => {
    await using opened = await openStore();
    const { store, path } = opened;
    const [row, rows] = await readForPage(() =>
      Promise.all([
        store.get('INSERT INTO t (v) VALUES (1) RETURNING id'),
        store.all(
          'WITH one AS (SELECT 2 AS v) INSERT INTO t (v) SELECT v FROM one RETURNING id'
        ),
      ])
    );

    assert.deepEqual([row?.id, rows[0]?.id], [1, 2]);

    const reader = startSqliteThread({ path, readOnly: true });
    const queries = createThreadQueries(reader.ask);

    await assert.rejects(queries.get('DELETE FROM t RETURNING id'), {
      errcode: SQLITE_READONLY,
    });
    await reader.close();
  });

  it('fold letters outside ASCII like the writer', async () => {
    await using opened = await openStore();
    const row = await readForPage(() =>
      opened.store.get("SELECT lower('ÄÖÜ') AS v")
    );

    assert.equal(row?.v, 'äöü');
  });

  it('leave one thread free of heavy ones, so a small one does not wait behind them', async () => {
    await using opened = await openStore();
    const { store } = opened;
    const readers = started.filter(
      ({ options }) => options.workerData.readOnly
    );

    // The first runs show which is heavy and which is not.
    await readForPage(() => store.get(HEAVY));
    await readForPage(() => count(store));

    for (const { sent } of readers) {
      sent.length = 0;
    }

    let heavyDone = 0;
    const heavy = Array.from({ length: 4 }, async () => {
      await readForPage(() => store.get(HEAVY));
      heavyDone += 1;
    });
    await readForPage(() => count(store));
    await readForPage(() => count(store));
    const before = heavyDone;
    await Promise.all(heavy);

    assert.equal(before, 0);
    assert.deepEqual(
      readers.map(({ sent }) => [
        sent.filter(({ sql }) => sql === HEAVY).length,
        sent.filter(({ sql }) => sql !== HEAVY).length,
      ]),
      // Two heavy readers, the one for small reads, and the one for backups.
      [
        [2, 0],
        [2, 0],
        [0, 2],
        [0, 0],
      ]
    );
  });

  it('leave one thread free of those that did not run yet, which may all be heavy', async () => {
    await using opened = await openStore();
    const { store } = opened;
    await readForPage(() => count(store));

    let heavyDone = 0;
    const heavy = Array.from({ length: 3 }, async (_, i) => {
      await readForPage(() => store.get(`${HEAVY} -- ${i}`));
      heavyDone += 1;
    });
    await readForPage(() => count(store));
    const before = heavyDone;
    await Promise.all(heavy);

    assert.equal(before, 0);
  });

  it('count as heavy for a while after they were, but not forever', t => {
    const { performance } = globalThis;
    let now = 1;
    t.mock.method(performance, 'now', () => now);
    const reads = createHeavyReads();

    reads.note('small', 1);
    reads.note('heavy', 50);
    reads.note('heavy', 1);

    assert.deepEqual(
      ['small', 'heavy', 'new'].map(sql => reads.has(sql)),
      [false, true, true]
    );

    now += 60 * 60 * 1000;
    reads.note('heavy', 1);

    assert.equal(reads.has('heavy'), false);

    for (let i = 0; i < READS_KNOWN; i++) {
      reads.note(`SELECT ${i}`, 1);
    }

    assert.equal(reads.has('small'), true, 'forgotten');
  });
});

describe('what is deleted', () => {
  const SECRET = 'a prompt nobody should read again';

  for (const [what, sql] of [
    ['deleted', 'DELETE FROM t'],
    ['replaced', "UPDATE t SET v = 'x'"],
  ]) {
    it(`does not stay in the file once it is ${what}`, async () => {
      await using dir = await tempDirectory('vsp-threads-');
      const path = join(dir.path, 'test.db');
      const store = openSqliteStore({ path });
      await store.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v)');
      // One that fits a page, and one that takes pages of its own.
      for (const v of [SECRET, SECRET.repeat(500)]) {
        await store.run('INSERT INTO t (v) VALUES (?)', [v]);
      }

      await store.run(sql);
      // Writes the journal into the file and removes it.
      await store.close();

      const bytes = await readFile(path);
      assert.equal(bytes.includes(SECRET), false);
    });
  }
});

describe('transactions on the writing thread', () => {
  it('run in the context of who started them, also while others wait', async () => {
    await using opened = await openStore();
    const { store } = opened;
    const caller = new AsyncLocalStorage();

    const seen = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        caller.run(i, () =>
          store.tx(async db => {
            const before = caller.getStore();
            await db.run('INSERT INTO t (v) VALUES (?)', [i]);

            return [before, caller.getStore(), store.inTx()];
          })
        )
      )
    );

    assert.deepEqual(
      seen,
      Array.from({ length: 20 }, (_, i) => [i, i, true])
    );
  });

  it('refuse what their body left running, so it cannot write into another one', async () => {
    await using opened = await openStore();
    const { store } = opened;
    /** @type {PromiseWithResolvers<void>} */
    const later = Promise.withResolvers();
    /** @type {Promise<unknown>[]} */
    const left = [];

    /** @param {() => Promise<unknown>} work - Goes on after the end */
    const leave = work => {
      left.push(
        (async () => {
          await later.promise;
          await work();
        })()
      );
    };

    await store.tx(async db => {
      leave(() => db.run('INSERT INTO t (v) VALUES (1)'));
      leave(() => store.run('INSERT INTO t (v) VALUES (2)'));
      leave(() => store.tx(inner => inner.run('INSERT INTO t (v) VALUES (3)')));
      leave(async () => assert.equal(inOpenTransaction(), false));
    });
    const held = await holdTransaction(store);
    later.resolve();
    const outcomes = await Promise.allSettled(left);
    await held.commit();
    const rows = await count(store);

    assert.deepEqual(
      outcomes.map(({ status }) => status),
      ['rejected', 'rejected', 'rejected', 'fulfilled']
    );
    assert.ok(
      outcomes[0]?.status === 'rejected' &&
        /this transaction ended/.test(outcomes[0].reason.message)
    );
    assert.equal(rows, 1);
  });

  it('are undone when they take too long, and the next one goes on', async () => {
    await using opened = await openStore();
    const { store } = opened;
    /** @type {PromiseWithResolvers<void>} */
    const answer = Promise.withResolvers();
    /** @type {Promise<unknown> | undefined} */
    let rest;

    const slow = store.tx(
      db => {
        rest = (async () => {
          await db.run('INSERT INTO t (v) VALUES (1)');
          await answer.promise;
          await db.run('INSERT INTO t (v) VALUES (2)');
        })();

        return rest;
      },
      { limitMs: 50 }
    );
    const next = store.run('INSERT INTO t (v) VALUES (3)');

    await assert.rejects(slow, error => hasErrorCode(error, 'E_UNAVAILABLE'));
    await next;
    answer.resolve();
    await assert.rejects(Promise.resolve(rest), /took longer than 0.05 s/);

    const rows = await store.all('SELECT v FROM t');

    assert.deepEqual(
      rows.map(({ v }) => v),
      [3]
    );
  });

  it('save nothing when the disk is full, not even what was on its way', async () => {
    await using opened = await openStore();
    const { store } = opened;
    const size = await store.get('PRAGMA page_count');
    const big = 'x'.repeat(200_000);
    await store.get(`PRAGMA max_page_count = ${size?.page_count + 5}`);

    await assert.rejects(
      store.tx(async db => {
        const outcomes = await Promise.allSettled([
          db.run('INSERT INTO t (v) VALUES (1)'),
          db.run('INSERT INTO t (v) VALUES (?)', [big]),
          db.run('INSERT INTO t (v) VALUES (3)'),
        ]);
        const [, full, after] = outcomes;

        assert.ok(full?.status === 'rejected');
        assert.equal(full.reason.errcode, SQLITE_FULL);
        assert.ok(after?.status === 'rejected');
        assert.match(after.reason.message, /already undid/);
      }),
      /already undid/
    );
    const kept = await count(store);

    assert.equal(kept, 0);

    await store.get('PRAGMA max_page_count = 100000');
    await store.tx(db => db.run('INSERT INTO t (v) VALUES (?)', [big]));
    const rows = await count(store);

    assert.equal(rows, 1);
  });
});

describe('what crosses between the threads', () => {
  it('keeps values as they were, large ones too', async () => {
    await using opened = await openStore();
    const { store } = opened;
    const values = [
      'text \0 ü 😀',
      2 ** 40,
      1.5,
      null,
      new Uint8Array([0, 255, 7]),
      'y'.repeat(20_000_000),
    ];

    for (const value of [...values, /** @type {any} */ (true)]) {
      await store.run('INSERT INTO t (v) VALUES (?)', [value]);
    }

    const written = await store.all('SELECT v FROM t ORDER BY id');
    const read = await readForPage(() =>
      store.all('SELECT v FROM t ORDER BY id')
    );
    const big = await store.get('SELECT ? AS v', [12n]);

    assert.deepEqual(
      written.map(({ v }) => v),
      [...values, 1]
    );
    assert.deepEqual(read, written);
    assert.equal(big?.v, 12);
  });

  it('keeps messages and codes of errors, and names the caller', async () => {
    await using opened = await openStore();
    const { store } = opened;
    await store.exec(
      'CREATE UNIQUE INDEX one ON t (v); CREATE TABLE c (t INTEGER REFERENCES t (id))'
    );
    await store.run('INSERT INTO t (v) VALUES (1)');

    await assert.rejects(store.run('INSERT INTO t (v) VALUES (1)'), error => {
      assert.ok(hasErrorCode(error, 'E_CONFLICT'));
      const { message, cause } = /** @type {any} */ (error);
      assert.equal(message, 'conflicts with an existing row (t.v)');
      assert.equal(cause.message, 'UNIQUE constraint failed: t.v');

      return true;
    });
    await assert.rejects(store.run('INSERT INTO c (t) VALUES (9)'), error => {
      const { code, errcode, stack } = /** @type {any} */ (error);
      assert.equal(code, 'ERR_SQLITE_ERROR');
      assert.equal(errcode, NO_KEY);
      assert.match(stack, /sqlite-threads\.test/);

      return true;
    });
    await assert.rejects(store.get('SELECT missing FROM t'), {
      message: 'no such column: missing',
    });
    await assert.rejects(
      store.run('INSERT INTO t (v) VALUES (?)', [
        /** @type {any} */ (() => {}),
      ]),
      { name: 'DataCloneError' }
    );
    const rows = await count(store);

    assert.equal(rows, 1);
  });

  it('is no secret: no environment, no buffer that a value shares with others', async () => {
    await using opened = await openStore();
    const secret = Buffer.from('a key beside it');
    const value = Buffer.from('value');
    assert.equal(value.buffer, secret.buffer, 'Node.js pools small buffers');

    await opened.store.run('INSERT INTO t (v) VALUES (?)', [value]);

    const sent = started.flatMap(thread => thread.sent);
    const passed = sent.flatMap(({ params = [] }) => params);

    assert.deepEqual(
      passed.map(({ buffer }) => buffer.byteLength),
      [value.length]
    );
    // The writer, the readers and the one for backups.
    assert.equal(started.length, SQLITE_READERS + 2);

    for (const { options } of started) {
      assert.deepEqual(options.env, {});
      // Only the writer is told the level it saves with.
      const { synchronous, ...rest } = options.workerData;
      assert.deepEqual(Object.keys(rest), ['path', 'readOnly']);
      assert.ok([undefined, 'FULL'].includes(synchronous));
    }
  });
});

/** More questions than a thread answers before it is gone. */
const ENDLESS = 1_000_000;

describe('a database thread that ends', () => {
  for (const readOnly of [false, true]) {
    it(`fails what waits for it and is reported once (${readOnly ? 'reader' : 'writer'})`, async () => {
      /** @type {Error[]} */
      const failures = [];
      await using opened = await openStore({
        onFailure: error => failures.push(error),
      });
      const { store } = opened;
      // The writer, or a reader: the first only runs heavy reads.
      const thread = started[readOnly ? 2 : 0];
      /**
       * Work that only the end of its thread stops: a few questions could all
       * be answered before the thread is gone.
       *
       * @returns {Promise<any>} It
       */
      const work = () =>
        readOnly
          ? readForPage(async () => {
              for (let i = 0; i < ENDLESS; i += 1) {
                await store.get('SELECT count(*) FROM t');
              }
            })
          : store.tx(async db => {
              for (let i = 0; i < ENDLESS; i += 1) {
                await db.run('INSERT INTO t (v) VALUES (1)');
              }
            });

      const pending = work();
      await setImmediate();
      void thread?.worker.terminate();

      await assert.rejects(pending, /a database thread ended/);
      await assert.rejects(work(), /a database thread ended/);
      assert.equal(failures.length, 1);
      assert.match(String(failures[0]?.message), /a database thread ended/);
    });
  }

  it('fails the reads that wait for others too, so nobody waits for them to stop', async () => {
    await using opened = await openStore();
    const { store } = opened;
    await readForPage(() => store.get(HEAVY));
    const waiting = Array.from({ length: 20 }, () =>
      readForPage(() => store.get(HEAVY))
    );
    void started[0]?.worker.terminate();

    const outcomes = await Promise.allSettled(waiting);
    await store.close();
    const answered = outcomes.filter(({ status }) => status === 'fulfilled');
    const refused = outcomes.findLast(({ status }) => status === 'rejected');

    assert.ok(answered.length < 5, `${answered.length} were still answered`);
    assert.match(
      String(refused?.status === 'rejected' && refused.reason),
      /a database thread ended/
    );
  });

  it('gives the reason to whoever asks when it cannot open the database', async () => {
    await using dir = await tempDirectory('vsp-threads-');
    /** @type {Error[]} */
    const failures = [];
    const store = openSqliteStore({
      path: dir.path,
      readers: SQLITE_READERS,
      onFailure: error => failures.push(error),
    });

    for (const ask of [
      () => store.get('SELECT 1'),
      () => store.tx(db => db.get('SELECT 1')),
      () => store.inspectFiles(),
      () => store.backup(join(dir.path, 'copy')),
    ]) {
      await assert.rejects(ask, { errcode: SQLITE_CANTOPEN });
    }

    await store.close();
    assert.deepEqual(failures, []);
    assert.equal(started.length, 1);
  });

  it('is reported when a reader cannot start', async () => {
    /** @type {PromiseWithResolvers<Error>} */
    const failed = Promise.withResolvers();
    change = options =>
      options.readOnly ? { ...options, path: '/nonexistent/a.db' } : options;
    await using _opened = await openStore({ onFailure: failed.resolve });
    const error = /** @type {any} */ (await failed.promise);

    assert.equal(error.errcode, SQLITE_CANTOPEN);
  });
});

describe('a store with several connections', () => {
  it(
    'keeps the locks on its files when one closes, and removes the journal at the end',
    { skip: process.platform !== 'linux' },
    async () => {
      const opened = await openStore();
      const { store, path } = opened;
      const HELD = { deleted: [], unlocked: [] };
      await store.run('INSERT INTO t (v) VALUES (1)');
      await readForPage(() => count(store));

      const first = await store.inspectFiles();
      await store.backup(`${path}.copy`);
      const afterBackup = await store.inspectFiles();

      const reader = startSqliteThread({ path, readOnly: true });
      await createThreadQueries(reader.ask).all('SELECT * FROM t');
      await reader.close();
      const afterClose = await store.inspectFiles();

      assert.deepEqual([first, afterBackup, afterClose], [HELD, HELD, HELD]);

      await store.close();
      const left = await Promise.all(sqliteFiles(path).map(pathExists));

      assert.deepEqual(left, [true, false, false]);
      await opened[Symbol.asyncDispose]();
    }
  );

  it('copies the database while a transaction is open', async () => {
    await using opened = await openStore();
    const { store, path } = opened;
    const held = await holdTransaction(store);

    await store.backup(`${path}.copy`);
    await held.commit();

    const copy = openSqliteStore({ path: `${path}.copy` });
    const rows = await count(copy);
    await copy.close();

    assert.equal(rows, 0);
  });

  it('starts no thread for a copy, whose program an update may have replaced', async () => {
    await using opened = await openStore();
    const { store, path } = opened;
    const before = started.length;

    await store.backup(`${path}.copy`);

    assert.equal(started.length, before);
  });

  it('makes no copy once it closed, which would open the database again', async () => {
    await using opened = await openStore();
    const { store, path } = opened;
    // The first copy may still be made: it was asked for before the end.
    await Promise.allSettled([store.close(), store.backup(`${path}.copy`)]);
    await assert.rejects(store.backup(`${path}.late`), /database is not open/);
    const left = await Promise.all(
      [...sqliteFiles(path), `${path}.late`].map(pathExists)
    );

    assert.deepEqual(left, [true, false, false, false]);
  });

  it('answers what was asked before it closes, and nothing after', async () => {
    await using opened = await openStore();
    const { store } = opened;
    const page = readForPage(() => store.get(HEAVY));
    const write = store.tx(async db => {
      await setTimeout(20);
      await db.run('INSERT INTO t (v) VALUES (1)');

      return count(db);
    });
    await store.close();
    const answers = await Promise.all([page, write]);

    assert.deepEqual(answers, [{ n: 3_000_000 }, 1]);
    await assert.rejects(count(store), /database is not open/);
    await assert.rejects(
      readForPage(() => count(store)),
      /database is not open/
    );
  });

  it('has one connection only in memory, also for pages and a copy', async () => {
    await using dir = await tempDirectory('vsp-threads-');
    const file = join(dir.path, 'copy.db');
    await using opened = await openStore({ path: ':memory:' });
    const { store } = opened;
    await store.run('INSERT INTO t (v) VALUES (1)');
    const rows = await readForPage(() => count(store));
    await store.backup(file);
    const copied = await pathExists(file);

    assert.equal(rows, 1);
    assert.equal(copied, true);
    assert.equal(started.length, 1);
  });

  it('starts no reading thread for a program that only opens the store', async () => {
    await using dir = await tempDirectory('vsp-threads-');
    const store = openSqliteStore({ path: join(dir.path, 'test.db') });
    const row = await readForPage(() => store.get('SELECT 1 AS one'));
    await store.close();

    assert.equal(row?.one, 1);
    assert.equal(started.length, 1);
  });
});
