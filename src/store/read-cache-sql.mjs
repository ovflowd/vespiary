/**
 * What the read cache needs to know about a statement and about the database.
 * It errs one way only: a table too many is forgotten or left uncached.
 */
import { STORE_CACHE_STATEMENTS } from './constants.mjs';
import { isRead } from './sql.mjs';

/** @import { Queryable, StatementFacts, StoreCatalog } from './types.d.ts' */

/** Strings, quoted names, comments and words. */
const TOKENS =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*/g;

/** Quoting this module does not read: escape strings and dollar quotes. */
const UNREADABLE = /\bE'|\bU&|\$\$|\$[A-Za-z_]\w*\$/i;

const WRITE_VERB = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;
const SCHEMA_VERB =
  /\b(?:CREATE|ALTER|DROP|TRUNCATE|RENAME|REINDEX|ATTACH|DETACH|VACUUM|PRAGMA)\b/i;

/** What gives another answer to the same question. */
const VOLATILE =
  /\b(?:current_timestamp|current_date|current_time|localtime|localtimestamp)\b|\b(?:random|randomblob|now|unixepoch|datetime|date|time|julianday|strftime|timeofday|clock_timestamp|statement_timestamp|transaction_timestamp|nextval|currval|lastval|setval|changes|total_changes|last_insert_rowid|gen_random_uuid|txid_current|age)\s*\(|\b(?:pg_|sqlite_|information_schema)/i;

/** Free text searches: their words are no key to keep. */
const SEARCH =
  /\b(?:LIKE|ILIKE|MATCH|GLOB|REGEXP|SIMILAR)\b|~|\b(?:instr|strpos|similarity|to_tsquery|plainto_tsquery|websearch_to_tsquery)\s*\(/i;

const LOCKING = /\bFOR\s+(?:UPDATE|SHARE|NO\s+KEY|KEY\s+SHARE)\b/i;

/**
 * Without it a statement reads no table. The schema is not read for one such as
 * `SELECT 1`, which connects a store before a transaction of another.
 */
const FROM = /\bFROM\b/i;

/**
 * Reads a statement: the words that may name a table, and why its answer may
 * not be kept.
 *
 * @param {string} sql - The statement
 * @returns {StatementFacts} What it says
 */
const readStatement = sql => {
  const words = new Set();
  let now = false;

  const code = sql.replaceAll(TOKENS, token => {
    if (token.startsWith('--') || token.startsWith('/*')) {
      return ' ';
    }

    if (token.startsWith("'")) {
      const text = token.slice(1, -1).toLowerCase();
      // SQLite also takes a string for a table's name.
      words.add(text);
      now ||= text === 'now';

      return ' ';
    }

    const word = token.startsWith('"') ? token.slice(1, -1) : token;
    words.add(word.toLowerCase());

    return word;
  });
  const unsure = UNREADABLE.test(sql);

  return {
    words: [...words],
    cacheable:
      !unsure &&
      !now &&
      isRead(sql) &&
      FROM.test(code) &&
      !VOLATILE.test(code) &&
      !SEARCH.test(code) &&
      !LOCKING.test(code),
    write: !unsure && WRITE_VERB.test(sql) && !SCHEMA_VERB.test(code),
    schema: SCHEMA_VERB.test(code),
  };
};

/**
 * Remembers what `readStatement` found, as the same statements come again.
 *
 * @returns {(sql: string) => StatementFacts} The remembering reader
 */
export const createStatementReader = () => {
  /** @type {Map<string, StatementFacts>} */
  const known = new Map();

  return sql => {
    const facts = known.get(sql) ?? readStatement(sql);

    if (!known.has(sql)) {
      known.set(sql, facts);

      if (known.size > STORE_CACHE_STATEMENTS) {
        const [oldest] = known.keys();

        known.delete(/** @type {string} */ (oldest));
      }
    }

    return facts;
  };
};

/** What the database says about itself, by driver. */
const CATALOG = {
  sqlite: {
    tables: `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')`,
    triggers: `SELECT tbl_name AS name, sql AS body FROM sqlite_master WHERE type = 'trigger'`,
    cascades: `SELECT f."table" AS parent, m.name AS child FROM sqlite_master m, pragma_foreign_key_list(m.name) f
      WHERE m.type = 'table' AND (f.on_delete IN ('CASCADE', 'SET NULL', 'SET DEFAULT') OR f.on_update IN ('CASCADE', 'SET NULL', 'SET DEFAULT'))`,
  },
  postgres: {
    tables: `SELECT c.relname AS name, CASE WHEN c.relkind IN ('r', 'p') AND NOT c.relhasrules THEN 'table' ELSE 'view' END AS type
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY(current_schemas(false)) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
    triggers: `SELECT c.relname AS name, p.prosrc AS body FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE NOT t.tgisinternal AND n.nspname = ANY(current_schemas(false))`,
    cascades: `SELECT p.relname AS parent, c.relname AS child FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE k.contype = 'f' AND n.nspname = ANY(current_schemas(false))
        AND (k.confdeltype IN ('c', 'n', 'd') OR k.confupdtype IN ('c', 'n', 'd'))`,
  },
};

/** A trigger that runs what it does not name. */
const OPAQUE_BODY = /\b(?:EXECUTE|PERFORM|CALL)\b/i;

/**
 * Reads the tables and what a change of one changes besides.
 *
 * @param {Queryable} db - Where to read
 * @param {'sqlite' | 'postgres'} driver - The database
 * @returns {Promise<StoreCatalog>} The tables, for each what its triggers and
 * cascades change too, and those where that cannot be told
 */
export const readCatalog = async (db, driver) => {
  const queries = CATALOG[driver];
  const read = createStatementReader();
  const relations = await db.all(queries.tables);
  const tables = new Set(relations.map(row => String(row.name).toLowerCase()));
  const opaque = new Set(
    relations
      .filter(row => row.type !== 'table')
      .map(row => String(row.name).toLowerCase())
  );
  /** @type {Map<string, Set<string>>} */
  const also = new Map();

  /**
   * Notes that a change of one table changes another.
   *
   * @param {string} from - The table written
   * @param {string} to - The table that changes with it
   * @returns {void}
   */
  const link = (from, to) => {
    also.set(from, (also.get(from) ?? new Set()).add(to));
  };

  const triggers = await db.all(queries.triggers);

  for (const { name, body } of triggers) {
    const table = String(name).toLowerCase();
    const text = String(body);

    if (OPAQUE_BODY.test(text)) {
      opaque.add(table);
    }

    for (const word of read(text).words.filter(found => tables.has(found))) {
      link(table, word);
    }
  }

  const cascades = await db.all(queries.cascades);

  for (const { parent, child } of cascades) {
    link(String(parent).toLowerCase(), String(child).toLowerCase());
  }

  return { tables, also, opaque };
};
