/**
 * What the writes of a store change. Each table remembers when it last changed
 * and how many writes of it are under way; a kept answer counts only if none of
 * its tables did either since before it was read.
 */
import { PG_CACHE_HOLD_MS } from './constants.mjs';

/**
 * @import {
 *   CacheMark,
 *   CacheParts,
 *   CacheTransaction,
 *   ReadCache,
 *   Statement,
 *   StoreCatalog,
 * } from './types.d.ts'
 */

/**
 * A script that only tells PostgreSQL's planner how to work, as `byHashJoin`
 * sends: it changes no row.
 */
const PLANNER_ONLY =
  /^(?:\s*SET LOCAL enable_\w+(?:\s*=\s*|\s+TO\s+)\w+\s*(?:;|$))+\s*$/i;

/**
 * Which tables changed since when.
 *
 * @returns {CacheParts['marks']} The marks
 */
export const createMarks = () => {
  let epoch = 0;
  let sequence = 0;
  let everything = 0;
  /** @type {Map<string, number>} When each table last changed */
  const changed = new Map();
  /** @type {Map<string, number>} Writes of each table under way */
  const writing = new Map();

  /**
   * Counts a write of these tables as begun or ended.
   *
   * @param {readonly string[] | null} tables - Them, null for every one
   * @param {1 | -1} by - Begun or ended
   * @returns {void}
   */
  const count = (tables, by) => {
    if (!tables) {
      epoch += 1;
      everything += by;

      return;
    }

    sequence += 1;

    for (const table of tables) {
      changed.set(table, sequence);
      writing.set(table, (writing.get(table) ?? 0) + by);
    }
  };

  return {
    /**
     * Now, to be taken before a read is sent.
     *
     * @returns {CacheMark} The mark
     */
    mark: () => ({ epoch, sequence, at: performance.now() }),

    /**
     * Whether what was read after `since` is still what these tables hold.
     *
     * @param {CacheMark} since - Taken before the read
     * @param {readonly string[]} tables - What it read
     * @returns {boolean} False when in doubt
     */
    unchanged: (since, tables) =>
      since.epoch === epoch &&
      everything === 0 &&
      tables.every(
        table =>
          !writing.get(table) && (changed.get(table) ?? 0) <= since.sequence
      ),

    /**
     * Notes a write about to be sent.
     *
     * @param {readonly string[] | null} tables - What it changes, null for
     * whatever
     * @returns {() => void} To be called once it answered
     */
    begin(tables) {
      count(tables, 1);

      return () => count(tables, -1);
    },

    /**
     * Nothing read before now counts.
     *
     * @returns {void}
     */
    all() {
      epoch += 1;
    },
  };
};

/**
 * The tables a write changes: those it names, those their triggers and
 * cascades change, and so on.
 *
 * @param {StoreCatalog} catalog - The database's tables
 * @param {readonly string[]} words - What the statement names
 * @returns {string[] | null} Them, null when it cannot be told
 */
const changedBy = (catalog, words) => {
  const tables = new Set(words.filter(word => catalog.tables.has(word)));

  // A set grows while it is walked, so this follows each link.
  for (const table of tables) {
    if (catalog.opaque.has(table)) {
      return null;
    }

    for (const next of catalog.also.get(table) ?? []) {
      tables.add(next);
    }
  }

  return tables.size > 0 ? [...tables] : null;
};

/**
 * Collects what a transaction writes: nobody sees it before the commit.
 *
 * @param {{ affected: (statement: Statement) => { tables: string[] | null,
 * reschema: boolean }, begin: (tables: readonly string[] | null, reschema:
 * boolean) => () => void, late: () => void }} writes - What a statement
 * changes, how to note a write, and what to do about one that comes late
 * @returns {CacheTransaction} The collection
 */
const collect = ({ affected, begin, late }) => {
  /** @type {Set<string> | null} */
  let tables = new Set();
  let reschema = false;
  let over = false;

  return {
    /**
     * Notes a write of the transaction.
     *
     * @param {Statement} statement - The write
     * @returns {void}
     */
    note(statement) {
      // It runs after the transaction: nothing says when it is saved.
      if (over) {
        late();

        return;
      }

      const found = affected(statement);
      reschema ||= found.reschema;

      if (!found.tables) {
        tables = null;
      }

      for (const table of found.tables ?? []) {
        tables?.add(table);
      }
    },

    /**
     * Called as the COMMIT is sent.
     *
     * @returns {() => void} To be called once it answered
     */
    committing() {
      over = true;

      return tables?.size === 0 && !reschema
        ? () => {}
        : begin(tables && [...tables], reschema);
    },

    /**
     * Called when it is rolled back: nothing of it was saved.
     *
     * @returns {void}
     */
    undone() {
      over = true;
    },
  };
};

/**
 * Notes what the statements of the store change.
 *
 * @param {CacheParts} parts - The cache's
 * @returns {Pick<ReadCache, 'written' | 'transaction' | 'clear' | 'hold'> & {
 * held: () => boolean }} Ways to note writes, and whether the cache is held off
 */
export const createWrites = ({ statements, marks, shelf, schema }) => {
  let heldUntil = 0;

  /**
   * What a write changes, and whether it may change the schema.
   *
   * @param {Statement} statement - The write; a script names nothing
   * @returns {{ tables: string[] | null, reschema: boolean }} Them
   */
  const affected = ({ kind, sql }) => {
    if (kind === 'exec' && PLANNER_ONLY.test(sql)) {
      return { tables: [], reschema: false };
    }

    const facts = kind === 'exec' ? null : statements(sql);
    const catalog = schema.known();

    return {
      tables: facts?.write && catalog ? changedBy(catalog, facts.words) : null,
      reschema: !facts || facts.schema,
    };
  };

  /**
   * Notes writes about to be sent.
   *
   * @param {readonly string[] | null} tables - What they change, null for
   * whatever
   * @param {boolean} reschema - Whether the schema may change with them
   * @returns {() => void} To be called once they answered
   */
  const begin = (tables, reschema) => {
    const end = marks.begin(tables);

    if (!tables) {
      shelf.clear();
    }

    return () => {
      end();

      if (reschema) {
        schema.forget();
      }
    };
  };

  /** Nothing kept counts any more: another process changed the database. */
  const clear = () => {
    marks.all();
    shelf.clear();
    schema.forget();
  };

  /**
   * Keeps the cache off for a while, as a change may still arrive.
   *
   * @param {number} ms - How long
   * @returns {void}
   */
  const hold = ms => {
    clear();
    heldUntil = Math.max(heldUntil, performance.now() + ms);
  };

  /**
   * Keeps the cache off after a write that came too late to follow.
   *
   * @returns {void}
   */
  const late = () => hold(PG_CACHE_HOLD_MS);

  return {
    clear,
    hold,

    /**
     * Whether the cache is held off.
     *
     * @returns {boolean} True while it is
     */
    held: () => performance.now() < heldUntil,

    /**
     * Sends a statement outside of a transaction, which is saved with it.
     *
     * @template T
     * @param {Statement} statement - The write
     * @param {() => Promise<T>} send - Sends it
     * @returns {Promise<T>} What it returned
     */
    async written(statement, send) {
      const { tables, reschema } = affected(statement);
      const done = begin(tables, reschema);

      try {
        const result = await send();

        return result;
      } finally {
        done();
      }
    },

    /**
     * Starts collecting what a transaction writes.
     *
     * @returns {CacheTransaction} The collection
     */
    transaction: () => collect({ affected, begin, late }),
  };
};
