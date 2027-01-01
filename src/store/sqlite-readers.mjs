import {
  HEAVY_READ_CPU_MS,
  HEAVY_READ_KEPT_MS,
  READS_KNOWN,
} from './constants.mjs';
import { createThreadQueries, startSqliteThread } from './sqlite-thread.mjs';

/** @import { SqliteReaders, SqliteThread } from './types.d.ts' */

/**
 * Remembers which statements were light, by the CPU time the last runs took.
 * Elapsed time would call every read heavy on a slow disk. What did not run
 * yet may be heavy, so it counts as that: else a few new searches would take
 * every thread.
 *
 * @returns {{ has: (sql: string) => boolean, note: (sql: string, cpuMs: number) => void }}
 * Whether a statement counts as heavy, and a way to say what one took
 */
export const createHeavyReads = () => {
  /** @type {Map<string, number>} Until when each counts as heavy, 0 for not */
  const until = new Map();

  return {
    /**
     * Whether a statement counts as heavy now.
     *
     * @param {string} sql - The statement
     * @returns {boolean} False once it ran and was light
     */
    has: sql => until.get(sql) !== 0,

    /**
     * Says what a statement took. A light run does not end a heavy time.
     *
     * @param {string} sql - The statement
     * @param {number} cpuMs - Its CPU time
     * @returns {void}
     */
    note(sql, cpuMs) {
      const now = performance.now();
      const before = until.get(sql) ?? 0;
      const light = before > now ? before : 0;

      until.delete(sql);
      until.set(
        sql,
        cpuMs < HEAVY_READ_CPU_MS ? light : now + HEAVY_READ_KEPT_MS
      );

      if (until.size > READS_KNOWN) {
        const [oldest] = until.keys();

        until.delete(/** @type {string} */ (oldest));
      }
    },
  };
};

/**
 * Starts the threads that only read. Heavy reads, such as searches and totals,
 * run on all but the last, so one thread is always free of them for small
 * ones. A small read takes a thread that runs no heavy one. A statement is
 * known as small once it has run. One more thread makes the backups. It starts
 * with the others, so an update that replaced the program since cannot give it
 * a newer one.
 *
 * @param {{ path: string, count: number, onDeath: (error: Error) => void }}
 * options - The database, how many threads (two or more), and who hears of
 * one that ended
 * @returns {SqliteReaders} Their queries, the backups, and ways to end them
 */
export const startSqliteReaders = ({ path, count, onDeath }) => {
  const threads = Array.from({ length: count }, () =>
    startSqliteThread({ path, readOnly: true }, onDeath)
  );
  const copier = startSqliteThread({ path, readOnly: true }, onDeath);
  const all = [...threads, copier];
  const forHeavy = threads.slice(0, -1);
  const heavyReads = createHeavyReads();
  /** @type {Map<SqliteThread, number>} Heavy reads each thread still owes */
  const owed = new Map();

  /**
   * The thread for a statement: of those it may use, the least busy one.
   *
   * @param {boolean} heavy - Whether it counts as heavy
   * @returns {SqliteThread} The thread
   */
  const threadFor = heavy =>
    (heavy ? forHeavy : threads.filter(thread => !owed.get(thread))).reduce(
      (least, thread) => (thread.waiting() < least.waiting() ? thread : least)
    );

  return {
    queries: createThreadQueries(async question => {
      const { sql = '' } = question;
      const heavy = heavyReads.has(sql);
      const thread = threadFor(heavy);
      const weight = heavy ? 1 : 0;

      owed.set(thread, (owed.get(thread) ?? 0) + weight);

      try {
        const answer = await thread.ask(question);
        heavyReads.note(sql, answer.cpuMs ?? 0);

        return answer;
      } finally {
        owed.set(thread, (owed.get(thread) ?? 0) - weight);
      }
    }),

    /**
     * Copies the database and checks the copy.
     *
     * @param {string} file - Where the copy goes
     * @returns {Promise<void>}
     */
    async copy(file) {
      await copier.ask({ op: 'copy', sql: file });
    },

    /**
     * Looks at what each thread is at. A copy may take long, so it never
     * counts.
     *
     * @returns {number} The most looks that found one at the same question
     */
    look: () => Math.max(...all.map(thread => thread.look())),

    /**
     * Whether a thread may still be at a question.
     *
     * @returns {boolean} True while one owes an answer
     */
    owes: () => all.some(thread => thread.owes()),

    /**
     * Ends the threads once they answered what they were asked.
     *
     * @returns {Promise<void>}
     */
    async close() {
      await Promise.all(all.map(thread => thread.close()));
    },

    /**
     * Gives the threads up, with the answers they still owe.
     *
     * @param {Error} why - What to tell whoever still waits or asks
     * @returns {void}
     */
    stop(why) {
      for (const thread of all) {
        thread.stop(why);
      }
    },
  };
};
