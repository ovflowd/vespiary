import {
  lowerTextSearch,
  sqlList,
  textSearch,
  whereClause,
} from '#store/sql.mjs';

/** @import { SqlValue, Store } from '#store/types.d.ts' */
/** @import { ServiceDeps, SqlCondition } from './types.d.ts' */

/** The columns a job search looks in. */
const JOB_SEARCH_COLUMNS = ['title', 'prompt', 'id', 'branch'];

/**
 * A condition keeping jobs whose title, prompt, id or branch contains `text`,
 * as `textSearch` matches it.
 *
 * @param {string | undefined} text - The search text
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
export const jobSearch = text => textSearch(JOB_SEARCH_COLUMNS, text);

/**
 * As `lowerTextSearch`, for a text that is there.
 *
 * @param {string[]} columns - The columns, or expressions, to look in
 * @param {string} text - The search text, not only spaces
 * @returns {[string, ...SqlValue[]]} The condition
 */
const lowerSearch = (columns, text) =>
  /** @type {[string, ...SqlValue[]]} */ (lowerTextSearch(columns, text));

/**
 * A query for the ids of the jobs with a text in their id, title or branch.
 *
 * @param {string} text - The search text, not only spaces
 * @returns {[string, ...SqlValue[]]} The query
 */
const namedJobs = text => {
  const [sql, ...params] = lowerSearch(['job_id', 'title', 'branch'], text);

  return [`SELECT job_id FROM job_search WHERE ${sql}`, ...params];
};

/** The fewest letters the index of prompts can look up. */
const MIN_INDEXED = 3;

/** Up to so many jobs are read faster than every match in the index. */
const FEW_JOBS = 1000;

/** About how many pages of the index one step merges, to stay a short one. */
const MERGE_PAGES = 64;

/**
 * Merging rewrites the whole index, for one deleted job as for a thousand. So
 * it waits until one job in so many is gone, or one is gone for a day.
 */
const MERGE_SHARE = 100;
const MERGE_AFTER_SECONDS = 24 * 60 * 60;

/**
 * As `jobSearch`, for a text that is too short for the index of prompts on
 * SQLite. It reads the prompts of all jobs that the other conditions leave.
 *
 * @param {Store} store - The store
 * @param {string} text - The search text
 * @returns {SqlCondition} The condition, or nothing where the index serves
 */
const shortSearch = (store, text) => {
  const words = text.trim().toLowerCase();

  // SQLite reads a text up to its first NUL.
  if (
    store.driver !== 'sqlite' ||
    ([...words].length >= MIN_INDEXED && !words.includes('\0'))
  ) {
    return null;
  }

  const [named, ...names] = namedJobs(text);
  // Most prompts have such a short text as it is, and `LOWER` is a call from
  // SQLite back into JavaScript for each prompt.
  const [prompt, ...patterns] = lowerSearch(['prompt', 'LOWER(prompt)'], text);

  return [`(id IN (${named}) OR ${prompt})`, ...names, ...patterns];
};

/**
 * A query for the ids of the jobs `jobSearch` keeps, through the index that
 * migration 103 made, in a time that grows with the matches and not with the
 * prompts.
 *
 * @param {Store} store - The store
 * @param {string} text - The search text, not only spaces
 * @returns {[string, ...SqlValue[]]} The query
 */
export const foundJobs = (store, text) => {
  const short = shortSearch(store, text);

  if (short) {
    const [sql, ...params] = short;

    return [`SELECT id FROM jobs WHERE ${sql}`, ...params];
  }

  const [named, ...names] = namedJobs(text);

  if (store.driver === 'postgres') {
    const [prompt, ...patterns] = lowerSearch(['prompt'], text);

    return [
      `${named} UNION SELECT job_id FROM job_prompts WHERE ${prompt}`,
      ...names,
      ...patterns,
    ];
  }

  return [
    `${named} OR id IN (SELECT rowid FROM job_prompts WHERE job_prompts MATCH ?)`,
    ...names,
    `"${text.trim().toLowerCase().replaceAll('"', '""')}"`,
  ];
};

/**
 * As `jobSearch`, for few jobs. LIKE reads a prompt up to its first NUL on
 * SQLite, where the index of prompts has all of it.
 *
 * @param {Store} store - The store
 * @param {string} text - The search text, not only spaces
 * @returns {SqlCondition} The condition
 */
const fewSearch = (store, text) => {
  const search = jobSearch(text);

  if (!search || store.driver !== 'sqlite' || shortSearch(store, text)) {
    return search;
  }

  const [read, ...patterns] = search;

  return [
    `(${read} OR (instr(prompt, char(0)) > 0 AND instr(LOWER(prompt), ?) > 0))`,
    ...patterns,
    text.trim().toLowerCase(),
  ];
};

/**
 * As `jobSearch`, in the faster of two ways: a few jobs that the other
 * filters leave, such as those of a small project, are read. Among more, the
 * text is looked up in the index.
 *
 * @param {Store} store - The store
 * @param {string | undefined} text - The search text
 * @param {SqlCondition[]} filters - The filters that have an index
 * @returns {Promise<SqlCondition>} The condition, or nothing for no text
 */
export const jobSearchAmong = async (store, text, filters) => {
  if (!text?.trim()) {
    return null;
  }

  const { where, params } = whereClause(filters);

  if (where) {
    const row = await store.get(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM jobs ${where} LIMIT ?) AS few`,
      [...params, FEW_JOBS + 1]
    );

    if (Number(row?.n) <= FEW_JOBS) {
      return fewSearch(store, text);
    }
  }

  const [ids, ...words] = foundJobs(store, text);

  return shortSearch(store, text) ?? [`id IN (${ids})`, ...words];
};

/**
 * Whether searches have their index: always on SQLite, on PostgreSQL only
 * with its extension `pg_trgm`.
 *
 * @param {Store} store - The store
 * @returns {Promise<boolean>} False when a search reads all text
 */
export const hasSearchIndex = async store => {
  if (store.driver === 'sqlite') {
    return true;
  }

  const row = await store.get(
    "SELECT to_regclass('job_prompts_text') IS NOT NULL AS found"
  );

  return row?.found === true;
};

/**
 * Takes the words of deleted jobs out of the index on SQLite. A search no
 * longer finds them once the job is gone, but FTS5 only notes that and
 * drops them when it merges. Its `secure-delete` would do it at once, for
 * about 60 ms per job, during which nothing else runs. PostgreSQL cleans its
 * index by itself.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<void>}
 */
export const forgetDeleted = async ({ store }) => {
  if (store.driver !== 'sqlite') {
    return;
  }

  const gone = await store.all(
    'SELECT id FROM job_search WHERE job_id IS NULL'
  );

  const due = await store.get(
    `SELECT COUNT(*) <= ? OR
       (SELECT MIN(gone_at) FROM job_search) <= unixepoch() - ? AS yes
     FROM job_search`,
    [gone.length * MERGE_SHARE, MERGE_AFTER_SECONDS]
  );

  if (gone.length === 0 || !due?.yes) {
    return;
  }

  // A negative number starts to merge everything there is into one part, and
  // each further step goes on with it. SQLite documents that a step with
  // fewer than two changes had nothing left to do.
  let pages = -MERGE_PAGES;
  let changed = Infinity;

  while (changed >= 2) {
    changed = await store.tx(async db => {
      const before = await db.get('SELECT total_changes() AS n');
      await db.run(
        "INSERT INTO job_prompts (job_prompts, rank) VALUES ('merge', ?)",
        [pages]
      );
      const after = await db.get('SELECT total_changes() AS n');

      return Number(after?.n) - Number(before?.n);
    });
    pages = MERGE_PAGES;
  }

  // Jobs deleted meanwhile wait for the next time.
  await store.run(
    'DELETE FROM job_search WHERE job_id IS NULL AND id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(gone.map(row => row.id))]
  );
};

/**
 * A condition keeping rows whose job belongs to one of `projectIds`, as
 * `inProjects` does; a row of no job belongs to no project.
 *
 * @param {string} column - The job id column
 * @param {readonly string[] | null | undefined} projectIds - The projects
 * @returns {SqlCondition} The condition, or nothing to check
 */
export const jobInProjects = (column, projectIds) => {
  if (!projectIds) {
    return null;
  }

  return projectIds.length > 0
    ? [
        `${column} IN (SELECT id FROM jobs WHERE project_id IN ${sqlList(projectIds)})`,
        ...projectIds,
      ]
    : ['1 = 0'];
};
