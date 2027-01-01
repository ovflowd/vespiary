/**
 * The program of each thread that has a connection to a SQLite store. It gets
 * the path only: no environment and no key.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

import {
  IN_MEMORY,
  SQLITE_BUSY_TIMEOUT_MS,
  STATEMENT_CACHE_SIZE,
} from './constants.mjs';
import { checkSqliteCopy, restrictSqliteFiles } from './sqlite-files.mjs';
import { createJournalLimit } from './sqlite-journal.mjs';

/** @import { StatementSync } from 'node:sqlite' */
/** @import { MessagePort } from 'node:worker_threads' */
/**
 * @import {
 *   SqliteAnswer,
 *   SqliteFailure,
 *   SqliteQuestion,
 *   SqliteThreadOptions,
 *   SqlValue,
 * } from './types.d.ts'
 */

/**
 * Opens the database: the writer owner-only, in WAL mode, with foreign keys on
 * and overwriting what it frees, a reader so that SQLite itself refuses it a
 * write.
 *
 * @param {SqliteThreadOptions} options - The file, or `:memory:`, whether the
 * thread only reads, and the writer's `synchronous` level
 * @returns {DatabaseSync} The open database
 */
const openDatabase = ({ path, readOnly, synchronous = 'FULL' }) => {
  const isFile = path !== IN_MEMORY;

  if (isFile && !readOnly) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
    readOnly,
  });

  if (!readOnly) {
    // SQLite gives the -wal/-shm files the main file's mode, so tighten it
    // before WAL mode creates them, and theirs where a crash left them. By
    // path only: a descriptor of ours on them would drop SQLite's locks.
    if (isFile) {
      restrictSqliteFiles(path);
    }

    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`PRAGMA synchronous = ${synchronous}`);
    // Else a deleted or replaced text, such as a prompt, stays in the file
    // until something else takes its place. It does not erase every copy: the
    // text index and unused parts of pages can still hold the words.
    db.exec('PRAGMA secure_delete = ON');
  }

  // The built-in LOWER folds ASCII only, and postgres folds every letter, so
  // a search ignoring case would differ between the stores outside ASCII.
  db.function('lower', { deterministic: true }, text =>
    text === null ? null : String(text).toLowerCase()
  );

  return db;
};

/**
 * Caches prepared statements by SQL text, evicting the least recently used.
 *
 * @param {DatabaseSync} db - The database to prepare on
 * @returns {(sql: string) => StatementSync} The cached `prepare`
 */
const createStatementCache = db => {
  /** @type {Map<string, StatementSync>} */
  const statements = new Map();

  return sql => {
    const statement = statements.get(sql) ?? db.prepare(sql);

    statements.delete(sql);

    if (statements.size >= STATEMENT_CACHE_SIZE) {
      const [oldest] = statements.keys();

      statements.delete(/** @type {string} */ (oldest));
    }

    statements.set(sql, statement);

    return statement;
  };
};

/**
 * Converts booleans, which node:sqlite cannot bind, to 0 and 1.
 *
 * @param {SqlValue[]} params - The statement's parameters
 * @returns {SqlValue[]} Parameters node:sqlite accepts
 */
const toSqliteParams = params =>
  params.map(value => (typeof value === 'boolean' ? Number(value) : value));

/**
 * What the main thread gets of an error: a thread passes on no fields of it
 * but the message.
 *
 * @param {unknown} error - What a statement threw
 * @returns {SqliteFailure} Its message and codes
 */
const describeFailure = error => {
  const { message, code, errcode, errstr } = /** @type {SqliteFailure} */ (
    error
  );

  return { message, code, errcode, errstr };
};

const options = /** @type {SqliteThreadOptions} */ (workerData);
const port = /** @type {MessagePort} */ (parentPort);
const db = openDatabase(options);
const prepare = createStatementCache(db);
const limitJournal = createJournalLimit(db, options.path);

/**
 * Runs what the main thread asked for.
 *
 * @param {SqliteQuestion} question - What to run
 * @returns {unknown} What it returned
 */
const perform = ({ op, sql = '', params = [] }) => {
  switch (op) {
    case 'exec':
      return db.exec(sql);
    case 'run': {
      const { changes } = prepare(sql).run(...toSqliteParams(params));

      return { changes: Number(changes) };
    }
    case 'rollback':
      return db.isTransaction ? db.exec('ROLLBACK') : undefined;
    case 'copy':
      prepare('VACUUM INTO ?').run(sql);

      return checkSqliteCopy(sql);
    case 'close':
      return db.close();
    default:
      return prepare(sql)[op](...toSqliteParams(params));
  }
};

/**
 * Answers one question.
 *
 * @param {SqliteQuestion} question - What to run
 * @returns {SqliteAnswer} What it returned or threw
 */
const answer = question => {
  const { id, inTransaction } = question;
  const before = process.threadCpuUsage();

  try {
    // SQLite ends a transaction by itself when the disk is full, for one. What
    // its body still sends must not be saved without it.
    if (inTransaction && !db.isTransaction) {
      throw new Error('the database already undid this transaction');
    }

    const value = perform(question);
    const { user, system } = process.threadCpuUsage(before);

    return { id, value, cpuMs: (user + system) / 1000 };
  } catch (error) {
    return { id, failure: describeFailure(error) };
  }
};

port.on('message', question => {
  const answered = answer(question);

  try {
    port.postMessage(answered);
  } catch (error) {
    // An answer too large to hand over fails its statement, not the daemon.
    port.postMessage({ id: question.id, failure: describeFailure(error) });
  }

  if (question.op === 'close') {
    port.close();
  } else if (['run', 'exec'].includes(question.op) && !db.isTransaction) {
    limitJournal();
  }
});
