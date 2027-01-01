import { Worker } from 'node:worker_threads';

import { conflict } from '#core/errors.mjs';

import {
  SQLITE_CONSTRAINT_PRIMARYKEY,
  SQLITE_REWRITE,
  SQLITE_CONSTRAINT_UNIQUE,
  SQLITE_THREAD_YOUNG_MB,
} from './constants.mjs';
import { duplicateKey } from './errors.mjs';
import { readMovedNote } from './moved.mjs';

/**
 * @import {
 *   Queryable,
 *   SqliteAnswer,
 *   SqliteAsk,
 *   SqliteFailure,
 *   SqliteQuestion,
 *   SqliteThread,
 *   SqliteThreadOptions,
 *   SqlValue,
 * } from './types.d.ts'
 */

/**
 * The error of a failed statement, with SQLite's codes. A duplicate key is
 * `E_CONFLICT`, as from the postgres store.
 *
 * @param {SqliteFailure} failure - What the thread sent
 * @returns {Error} The error to throw
 */
const errorOf = ({ message, ...codes }) => {
  const error = Object.assign(new Error(message), codes);

  return codes.errcode === SQLITE_CONSTRAINT_UNIQUE ||
    codes.errcode === SQLITE_CONSTRAINT_PRIMARYKEY
    ? duplicateKey(message.replace(/^UNIQUE constraint failed: /, ''), error)
    : error;
};

/**
 * Copies bytes out of the buffer they are a view of. A message carries that
 * buffer whole, and Node.js keeps unrelated values, keys too, side by side in
 * one.
 *
 * @param {SqlValue} value - A statement parameter
 * @returns {SqlValue} The same value, sharing no memory
 */
const own = value =>
  value instanceof Uint8Array ? new Uint8Array(value) : value;

/**
 * The questions a thread has not answered yet.
 *
 * @returns {{ add: (id: number, long: boolean) => Promise<SqliteAnswer>,
 * settle: (answer: SqliteAnswer) => void, fail: (error: Error) => void,
 * size: () => number, look: () => number }} Ways to wait for one, to answer it
 * and to fail all, how many wait, and whether the thread is at the same one
 */
const createQuestions = () => {
  /** @type {Map<number, PromiseWithResolvers<SqliteAnswer> & { long: boolean }>} */
  const waiting = new Map();
  /** @type {number | null} The question the thread was at, at the last look. */
  let at = null;
  let looks = 0;

  return {
    /**
     * Waits for an answer.
     *
     * @param {number} id - The question
     * @param {boolean} long - Whether it may take as long as it takes
     * @returns {Promise<SqliteAnswer>} Its answer
     */
    add(id, long) {
      /** @type {PromiseWithResolvers<SqliteAnswer>} */
      const reply = Promise.withResolvers();

      waiting.set(id, { ...reply, long });

      return reply.promise;
    },

    /**
     * Hands an answer to whoever waits for it.
     *
     * @param {SqliteAnswer} answer - What the thread sent
     * @returns {void}
     */
    settle(answer) {
      waiting.get(answer.id)?.resolve(answer);
      waiting.delete(answer.id);
    },

    /**
     * Fails every question that still waits.
     *
     * @param {Error} error - Why
     * @returns {void}
     */
    fail(error) {
      for (const { reject } of waiting.values()) {
        reject(error);
      }

      waiting.clear();
    },

    /**
     * How many wait.
     *
     * @returns {number} The count
     */
    size: () => waiting.size,

    /**
     * Looks at the question the thread is at: the first asked of those not
     * answered, as it answers in turn. What waits behind it does not count,
     * and counting looks, not time, leaves out any while the daemon itself
     * stood still.
     *
     * @returns {number} How many looks before this one found it there, 0 for
     * none or one that may take long
     */
    look() {
      const [first] = waiting;
      const id = first && !first[1].long ? first[0] : null;

      looks = id !== null && id === at ? looks + 1 : 0;
      at = id;

      return looks;
    },
  };
};

/**
 * Why a thread could not go on. A moved database leaves a note in its place,
 * which says where it went: better told than "file is not a database".
 *
 * @param {string} path - The database file
 * @param {Error} error - What the thread ended with
 * @returns {Error} The error to tell whoever asks
 */
const failureOf = (path, error) => {
  try {
    const note = readMovedNote(path);

    return note ? conflict(note, undefined, error) : error;
  } catch {
    return error;
  }
};

/**
 * Creates the thread itself. It gets nothing of the daemon but the options.
 *
 * @param {SqliteThreadOptions} options - The database, and whether it only reads
 * @returns {Worker} The thread
 */
const createWorker = options =>
  new Worker(new URL('./sqlite-worker.mjs', import.meta.url), {
    name: options.readOnly ? 'vespiary-read' : 'vespiary-write',
    workerData: options,
    env: {},
    resourceLimits: { maxYoungGenerationSizeMb: SQLITE_THREAD_YOUNG_MB },
  });

/**
 * Asks a thread. A question is on its way once this returns, so questions keep
 * the order they were asked in.
 *
 * @param {Worker} worker - The thread
 * @param {ReturnType<typeof createQuestions>} questions - What waits for it
 * @param {() => Error | null} ended - Why nobody can ask it any more
 * @returns {SqliteThread['ask']} What runs a question there: `long` for one
 * that may take as long as it takes, as a migration's do; a backup and a
 * rewrite of the file always may
 */
const createAsk = (worker, questions, ended) => {
  let asked = 0;

  return async ({ long = false, ...question }) => {
    const gone = ended();

    if (gone) {
      throw gone;
    }

    const id = asked++;
    const params = question.params?.map(own);

    // Throws for a value that cannot cross, so before anybody waits.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    worker.postMessage({ ...question, params, id });
    worker.ref();

    const answer = await questions.add(
      id,
      long || question.op === 'copy' || SQLITE_REWRITE.test(question.sql ?? '')
    );

    if (answer.failure) {
      // Made here, so its stack names the caller.
      throw errorOf(answer.failure);
    }

    return answer;
  };
};

/**
 * Starts a thread with a connection of its own. It answers questions in the
 * order they were asked.
 *
 * @param {SqliteThreadOptions} options - The database, and whether it only reads
 * @param {(error: Error) => void} [onDeath] - Told when the thread ends though
 * nobody closed it
 * @returns {SqliteThread} The running thread
 */
export const startSqliteThread = (options, onDeath) => {
  const questions = createQuestions();
  /** @type {PromiseWithResolvers<void>} */
  const { promise: exited, resolve: exit } = Promise.withResolvers();
  /** @type {Error | null} */
  let ended = null;
  let closing = false;
  // Whether it was given up in the middle of a question.
  let abandoned = false;

  const worker = createWorker(options);

  // Only what somebody waits for keeps the process alive.
  worker.unref();

  worker.on('message', (/** @type {SqliteAnswer} */ answer) => {
    questions.settle(answer);

    if (questions.size() === 0 && !closing) {
      worker.unref();
    }
  });

  worker.on('error', error => {
    ended = failureOf(options.path, /** @type {Error} */ (error));
  });

  worker.on('exit', code => {
    ended ??= new Error(`a database thread ended (code ${code})`);
    questions.fail(ended);
    exit();

    if (!closing) {
      onDeath?.(ended);
    }
  });

  const ask = createAsk(worker, questions, () => ended);

  return {
    ask,

    waiting: questions.size,

    look: questions.look,

    /**
     * Whether the thread may still be at a question, also after it was given
     * up: ending the process would wait for it.
     *
     * @returns {boolean} True while it owes an answer
     */
    owes: () => abandoned || questions.size() > 0,

    /**
     * Closes the connection after what was asked before, and ends the thread.
     *
     * @returns {Promise<void>}
     */
    async close() {
      if (!closing && !ended) {
        closing = true;
        // Asked like a statement, so a close that hangs counts too.
        const closed = ask({ op: 'close' });
        ended = new Error('database is not open');
        await Promise.allSettled([closed, exited]);
      }

      await exited;
    },

    /**
     * Gives the thread up: whoever waits or asks fails, and nobody waits for
     * it to end, as one inside a statement ends only after that.
     *
     * @param {Error} why - What to tell them
     * @returns {void}
     */
    stop(why) {
      closing = true;
      ended ??= why;
      abandoned ||= questions.size() > 0;
      questions.fail(ended);
      exit();
      void worker.terminate();
      // terminate() keeps the process alive until the thread is gone.
      worker.unref();
    },
  };
};

/**
 * Query methods on a thread's connection.
 *
 * @param {SqliteThread['ask']} ask - Asks the thread
 * @returns {Queryable} The query methods
 */
export const createThreadQueries = ask => ({
  /**
   * Reads every row of a query.
   *
   * @param {string} sql - The statement
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<any>} The rows
   */
  async all(sql, params) {
    const { value } = await ask({ op: 'all', sql, params });

    return value;
  },

  /**
   * Reads the first row of a query.
   *
   * @param {string} sql - The statement
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<any>} The row, if any
   */
  async get(sql, params) {
    const { value } = await ask({ op: 'get', sql, params });

    return value;
  },

  /**
   * Runs a statement that returns no rows.
   *
   * @param {string} sql - The statement
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<any>} How many rows changed
   */
  async run(sql, params) {
    const { value } = await ask({ op: 'run', sql, params });

    return value;
  },

  /**
   * Runs a multi-statement script.
   *
   * @param {string} sql - The script
   * @returns {Promise<void>}
   */
  async exec(sql) {
    await ask({ op: 'exec', sql });
  },
});
