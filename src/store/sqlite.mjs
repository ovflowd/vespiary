import { writeSync } from 'node:fs';

import { conflict, invalid } from '#core/errors.mjs';

import {
  IN_MEMORY,
  SQLITE_SYNCHRONOUS,
  STUCK_CHECK_MS,
  STUCK_CHECKS,
} from './constants.mjs';
import { createMutex } from './mutex.mjs';
import { isPageRead, whileWriting } from './page-reads.mjs';
import { routeQueries } from './query-router.mjs';
import { createReadCache } from './read-cache.mjs';
import { onlyReads } from './sql.mjs';
import { inspectSqliteFiles } from './sqlite-files.mjs';
import { startSqliteReaders } from './sqlite-readers.mjs';
import { createThreadQueries, startSqliteThread } from './sqlite-thread.mjs';
import { createTransactions } from './sqlite-transactions.mjs';

/**
 * @import {
 *   Queryable,
 *   QueryRouter,
 *   ReadCache,
 *   SqliteReaders,
 *   SqliteStoreOptions,
 *   SqliteThread,
 *   Store,
 *   StoreFileHealth,
 *   TxOptions,
 * } from './types.d.ts'
 */

/** Kept from the start, so tests that replace timers cannot end the watch. */
const { clearInterval, setInterval } = globalThis;

/**
 * `process.exit` and the end of the event loop both wait for every thread, and
 * one inside a statement may never come. So an exit while one owes an answer
 * turns the process into one that only fails, and what runs the daemon starts
 * it again.
 *
 * @param {() => boolean} owes - Whether a thread does, asked at the exit
 * @returns {void}
 */
const exitWithoutThreads = owes => {
  process.once('exit', () => {
    if (!owes()) {
      return;
    }

    // The log may still be writing, and what comes next loses what it has not
    // written: the reason goes out at once, past it.
    try {
      writeSync(
        2,
        'vespiary: a database thread did not answer, so the process ends here\n'
      );
    } catch {
      // Nobody is reading: the end of the process matters more.
    }

    // Windows has no execve, and there this ends the process with status 1.
    if (process.platform === 'win32' || !process.execve) {
      process.kill(process.pid, 'SIGKILL');
    } else {
      process.execve('/bin/sh', ['sh', '-c', 'exit 1'], {});
    }
  });
};

/**
 * Looks at what the threads are at, and gives up on one that stays at the same
 * statement: nothing can end it from outside, so it counts as one that ended.
 *
 * @param {SqliteThread} writer - The writing thread
 * @param {() => SqliteReaders | null} readers - The readers, once they run
 * @param {(error: Error) => void} onStuck - Told once
 * @param {() => void} abandon - Has the exit not wait for a thread
 * @returns {() => void} Ends the watch
 */
const watchThreads = (writer, readers, onStuck, abandon) => {
  const watch = setInterval(() => {
    const writing = writer.look() >= STUCK_CHECKS;
    const reading = (readers()?.look() ?? 0) >= STUCK_CHECKS;

    if (!writing && !reading) {
      return;
    }

    clearInterval(watch);
    // Now, as the event loop may run out with nobody calling exit.
    abandon();

    const error = new Error(
      `a database thread did not answer for ${(STUCK_CHECKS * STUCK_CHECK_MS) / 60_000} minutes`
    );

    // A writer that still answers lets the daemon save what it can.
    if (writing) {
      writer.stop(error);
    }

    readers()?.stop(error);
    onStuck(error);
  }, STUCK_CHECK_MS);

  watch.unref();

  return () => clearInterval(watch);
};

/**
 * Starts the writing thread, and the readers once it made the file and its
 * journal: a read-only connection can do neither.
 *
 * @param {SqliteStoreOptions} options - The database and its `synchronous`
 * level, how many threads read, and who hears of a thread that ended or is stuck
 * @returns {{ writer: SqliteThread, opening: Promise<SqliteReaders | null>,
 * pages: () => Queryable | undefined, unwatch: () => void,
 * abandon: () => void }} The writer, the readers to wait for, their queries
 * once they run, a way to stop looking for a stuck thread, and one to have the
 * exit not wait for a thread
 */
const startThreads = ({
  path,
  synchronous = 'FULL',
  readers = 0,
  onFailure,
}) => {
  // The writer puts it into a PRAGMA, so only a known level.
  if (!SQLITE_SYNCHRONOUS.includes(synchronous)) {
    throw invalid(
      `sqlite synchronous must be one of ${SQLITE_SYNCHRONOUS.join(', ')}`
    );
  }

  /** @type {SqliteReaders | null} */
  let started = null;
  let opened = false;

  /**
   * Reports a thread that ended, and fails the reads that wait, as whoever
   * stops for it would wait for them too. A writer that never opened the
   * database fails what asks it instead, with the reason.
   *
   * @param {Error} error - Why
   * @returns {void}
   */
  const onDeath = error => {
    if (opened) {
      started?.stop(error);
      onFailure?.(error);
    }
  };

  const writer = startSqliteThread(
    { path, readOnly: false, synchronous },
    onDeath
  );

  /** @returns {boolean} Whether a thread may still be at a question */
  const owes = () => writer.owes() || (started?.owes() ?? false);

  /**
   * For whoever is about to end the process.
   *
   * @returns {void}
   */
  const abandon = () => {
    if (owes()) {
      exitWithoutThreads(owes);
    }
  };

  // Only for who can end the process for it: a tool waits, as for any disk.
  const unwatch = onFailure
    ? watchThreads(writer, () => started, onFailure, abandon)
    : () => {};

  /**
   * Waits for the writer, then starts the readers.
   *
   * @returns {Promise<SqliteReaders | null>} The readers, null without any
   */
  const open = async () => {
    await writer.ask({ op: 'get', sql: 'SELECT 1' });
    opened = true;

    if (readers && path !== IN_MEMORY) {
      started = startSqliteReaders({ path, count: readers, onDeath });
    }

    return started;
  };

  return {
    writer,
    opening: open(),

    /**
     * The queries of the readers.
     *
     * @returns {Queryable | undefined} Undefined until they run
     */
    pages: () => started?.queries,

    unwatch,
    abandon,
  };
};

/**
 * The read cache of a store. Other processes are noticed by the writer's
 * `data_version`, which moves with every commit but its own.
 *
 * @param {SqliteThread} writer - The writing thread
 * @param {() => Queryable} read - Reads past the cache
 * @param {string | undefined} verify - For tests, where differences go
 * @returns {ReadCache} The cache
 */
const createSqliteCache = (writer, read, verify) => {
  /** @type {number | undefined} */
  let version;
  const cache = createReadCache({
    driver: 'sqlite',
    catalog: read,
    verify,
    /**
     * Drops everything if another connection committed since the last look.
     * A writer at work is not waited for: the database is read instead.
     *
     * @param {boolean} wait - For tests: wait for it anyway
     * @returns {Promise<true | undefined>} Undefined when it could not look
     */
    async confirm(wait) {
      if (!wait && writer.waiting() > 0) {
        return undefined;
      }

      try {
        const { value } = await writer.ask({
          op: 'get',
          sql: 'PRAGMA data_version',
        });

        // Also the first time: nothing says since when what is kept holds.
        if (value.data_version !== version) {
          cache.clear();
        }

        version = value.data_version;

        return true;
      } catch {
        return undefined;
      }
    },
  });

  return cache;
};

/**
 * The writes of a store outside of transactions, one at a time.
 *
 * @param {{ direct: Queryable, exclusive: <T>(fn: () => Promise<T>) =>
 * Promise<T>, cache: ReadCache | undefined }} store - The writing thread's
 * queries, the line they wait in, and the read cache
 * @returns {Queryable} The queries
 */
const writesInLine = ({ direct, exclusive, cache }) =>
  routeQueries((run, statement) =>
    // The cache hears of it as it is sent, not as it joins the line.
    exclusive(() =>
      cache ? cache.written(statement, () => run(direct)) : run(direct)
    )
  );

/**
 * Where each statement of the store goes.
 *
 * @param {{ inLine: Queryable, writing: Queryable, current: () => Queryable |
 * undefined, pages: () => Queryable | undefined, cache: ReadCache | undefined
 * }} store - Reads and writes in line, the statements of the transaction the
 * caller is in, the readers, and the read cache
 * @returns {QueryRouter} The router
 */
const routeStatements =
  ({ inLine, writing, current, pages, cache }) =>
  (run, statement) => {
    if (!onlyReads(statement)) {
      return whileWriting(() => run(current() ?? writing));
    }

    const inside = current();

    if (inside) {
      return run(inside);
    }

    const page = isPageRead() ? pages() : undefined;

    /**
     * Reads it from a thread.
     *
     * @returns {ReturnType<typeof run>} What the database answers
     */
    const load = () => run(page ?? inLine);

    return cache ? cache.read(statement, load) : load();
  };

/**
 * Opens a SQLite store, whose statements run on threads of their own, so the
 * daemon's main thread does not wait for them.
 *
 * One thread writes. It has one connection for all, so an async transaction
 * body could interleave with unrelated statements from other requests: they
 * wait in line, one transaction or statement at a time. Reads wait there too,
 * and guards rely on it. Only the reads of a page (`readForPage`) go to the
 * `readers`, which see what is saved, beside the writes.
 *
 * @param {SqliteStoreOptions} options - The database file, or `:memory:`, its
 * `synchronous` level, FULL by default, how many threads read, and who hears of
 * a thread that ended
 * @returns {Store} The store
 */
export const openSqliteStore = options => {
  const { path } = options;
  const { writer, opening, pages, unwatch, abandon } = startThreads(options);
  const direct = createThreadQueries(writer.ask);
  const exclusive = createMutex();
  const inLine = routeQueries(run => exclusive(() => run(direct)));
  const cache = options.cache
    ? createSqliteCache(writer, () => pages() ?? inLine, options.verify)
    : undefined;
  const { current, tx } = createTransactions(writer, exclusive, cache);
  const writing = writesInLine({ direct, exclusive, cache });
  // Whoever asks the store gets the same error.
  const settled = Promise.allSettled([opening]);
  let closed = false;

  return {
    driver: 'sqlite',

    /**
     * Runs `fn` in a transaction, or inside the one already open.
     *
     * @template T
     * @param {(db: Queryable) => Promise<T>} fn - The transaction body
     * @param {TxOptions} [limits] - How long it may take
     * @returns {Promise<T>} What `fn` returned, once committed
     */
    tx: (fn, limits) => whileWriting(() => tx(fn, limits)),

    ...routeQueries(
      routeStatements({ inLine, writing, current, pages, cache })
    ),

    /**
     * What the read cache holds and did.
     *
     * @returns {ReturnType<Store['cacheStats']>} Null without one
     */
    cacheStats: () => cache?.stats() ?? null,

    /**
     * Whether the caller runs inside a transaction.
     *
     * @returns {boolean} True inside `tx`
     */
    inTx: () => current() !== undefined,

    /**
     * Copies the database into `file`, an empty file or none: `VACUUM INTO`
     * writes a consistent snapshot, and the copy is checked before it counts.
     * A store with readers has a thread for it, so nothing else waits.
     *
     * @param {string} file - Where the copy goes
     * @returns {Promise<void>}
     */
    async backup(file) {
      if (current()) {
        throw conflict('a backup cannot run inside a transaction');
      }

      const readers = await opening;

      await (readers
        ? readers.copy(file)
        : exclusive(() => writer.ask({ op: 'copy', sql: file })));
    },

    /**
     * Which of the database's files this process holds without SQLite's lock,
     * or has open though they were deleted.
     *
     * @returns {Promise<StoreFileHealth | null>} Null for `:memory:` and
     * where the platform cannot tell
     */
    async inspectFiles() {
      if (path === IN_MEMORY) {
        return null;
      }

      await opening;

      return inspectSqliteFiles(path);
    },

    /**
     * Nothing to shorten: no statement waits for another machine.
     *
     * @returns {void}
     */
    hurry() {},

    abandon,

    /**
     * Closes the database once running statements finish; later calls are
     * no-ops. The writer goes last: the last connection deletes -wal and
     * -shm, which one that only reads cannot.
     *
     * @returns {Promise<void>}
     */
    async close() {
      if (closed) {
        return;
      }

      closed = true;

      const [readers] = await settled;

      if (readers.status === 'fulfilled') {
        await readers.value?.close();
      }

      await exclusive(() => writer.close());
      // Only now: closing can get stuck too.
      unwatch();
    },
  };
};
