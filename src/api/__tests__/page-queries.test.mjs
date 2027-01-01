import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildApi } from '#test/in-process-api.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { fillEverything, idAt } from './fixtures/everything.mjs';

/** @import { SqlValue, StoreDriver } from '#store/types.d.ts' */
/** @import { Api } from './fixtures/everything.mjs' */

/** @typedef {{ sql: string, params: SqlValue[] }} Statement */

const JOB = `/jobs/${idAt('j_work', 1)}`;

/** The reads behind the pages of the dashboard, which others share. */
const PAGES = [
  '/status',
  '/metrics/overview',
  '/cluster/status',
  '/queue?view=summary',
  '/merge-queue',
  '/jobs?view=summary',
  '/jobs?state=succeeded',
  '/jobs?q=work',
  JOB,
  `${JOB}/usage`,
  `${JOB}/samples`,
  `${JOB}/comments`,
  '/tasks',
  '/tasks/boards',
  '/tasks/boards/bd_page/tasks',
  '/tasks/boards/bd_page/tasks?view=board',
  '/approvals?view=summary&state=pending',
  '/notifications',
  '/events/recent?types=alert&limit=100',
  '/events/recent?limit=100',
  '/logs?limit=100&minLevel=info',
  '/logs?q=step',
  '/audit',
  '/requests',
  `/requests/${idAt('r_agent', 1)}`,
  '/followups?grouped=page',
  '/review/metrics',
  '/usage?by=day',
  '/usage?by=job',
  '/usage/limits',
  '/accounts',
  '/nodes',
  '/nodes/node-0/samples',
  '/projects',
  '/projects/:id',
  '/projects/:id/checks',
  '/projects/:id/check-steps',
  '/people',
  '/groups',
  '/tokens',
  '/settings',
  '/board',
];

/** How many rows of everything a page is read with, first and then. */
const FEW = 10;
const MANY = 50;

/**
 * What still asks the database once per row, and no more often. Take an entry out with its
 * repair: one that nothing needs fails the test too.
 */
const GROWS = [
  {
    pages: /^\/notifications/,
    sql: /^SELECT (?:\* FROM events WHERE type = \? AND subject_id = \?|value FROM kv) /,
    why: 'the tunnel and the available updates of each node, of at most 100',
  },
  {
    pages: /^\/(?:events|logs)/,
    sql: /FROM approvals/,
    why: 'the project of each approval, for somebody who sees some projects only',
  },
  {
    pages: /^\/(?:status|queue)/,
    sql: /^SELECT \* FROM jobs WHERE id=\?$/,
    why: 'whether the series of each waiting review is paused',
  },
  {
    pages: /^\/queue/,
    sql: /review_series_id|review_extensions/,
    why: 'the rounds left of each waiting review',
  },
  {
    pages: /^\/followups/,
    sql: /^SELECT id, state, review_status FROM jobs WHERE id=\?$/,
    why: 'the work of each finding on the page, at most 50',
  },
  {
    pages: /^\/cluster\/status/,
    sql: /FROM runner_slots/,
    why: 'the runners of each node, and there are few nodes',
  },
];

/** The tables that grow with every job, and which no page may read whole. */
const LARGE = [
  'jobs',
  'job_search',
  'events',
  'samples',
  'usage',
  'audit',
  'check_history',
];

/** What still reads one of them whole, as `GROWS`. */
const SCANS = [
  {
    sql: /^SELECT (?:state, )?COUNT\(\*\) AS n FROM jobs(?: GROUP BY state)?$/,
    why: 'counts every job, for which it reads an index alone',
  },
  {
    sql: /^WITH found \(id\) AS MATERIALIZED \(SELECT job_id FROM job_search /,
    why: 'looks in any part of the title and branch of each job, which have a table without the prompts',
  },
  {
    sql: /^WITH RECURSIVE members\(id\)/,
    why: 'the jobs that belong together, on the page of one',
  },
  {
    pages: /^\/review\/metrics$/,
    sql: /^SELECT string_agg\(.* AS outcomes FROM jobs WHERE review_status IS NOT NULL/,
    why: 'adds up every reviewed job, for which it reads one short entry each in an index alone',
  },
  {
    sql: /^WITH prices.* FROM usage u /,
    why: 'the usage of each job, of all times',
  },
];

/**
 * A statement in one line, the same for any number of values.
 *
 * @param {string} sql - The statement
 * @returns {string} Its text
 */
const textOf = sql =>
  sql
    .replaceAll(/\?(?:,\s*\?)+/g, '?')
    .replaceAll(/\s+/g, ' ')
    .trim();

/**
 * What a statement reads whole of the large tables, by the plan, which does
 * not depend on how busy the machine is. A page that is full ends a read in
 * order. The plan cannot tell how far that one goes, nor whether the MIN or
 * MAX of a column has an index.
 *
 * @param {Api['store']} store - The SQLite store
 * @param {Statement} statement - A read
 * @returns {Promise<string[]>} The steps of the plan that do
 */
const wholeReads = async (store, { sql, params }) => {
  const text = textOf(sql);
  const rows = await store.all(`EXPLAIN QUERY PLAN ${sql}`, params);
  // Sorting, grouping and counting take every row before the first answer.
  const stopsEarly =
    /\bLIMIT \?(?: OFFSET \?)?$/.test(text) &&
    !/\b(?:GROUP BY|DISTINCT|(?:COUNT|SUM|TOTAL|AVG|MIN|MAX)\()/i.test(text) &&
    !rows.some(({ detail }) =>
      /^USE TEMP B-TREE FOR (?:ORDER BY|GROUP BY|DISTINCT)$/.test(
        String(detail)
      )
    );

  return rows
    .filter(({ detail, parent }) => {
      const [, name] = /^SCAN (\w+)/.exec(String(detail)) ?? [];
      // The limit ends the outer read alone.
      return (
        name &&
        !(stopsEarly && Number(parent) === 0) &&
        LARGE.some(
          table =>
            name === table ||
            new RegExp(`\\b${table} (?:AS )?${name}\\b`).test(text)
        )
      );
    })
    .map(({ detail }) => String(detail));
};

/**
 * How often each statement was sent.
 *
 * @param {Statement[]} statements - The statements
 * @returns {Map<string, number>} The counts by `textOf`
 */
const countByText = statements => {
  const groups = Map.groupBy(statements, ({ sql }) => textOf(sql));

  return new Map([...groups].map(([sql, group]) => [sql, group.length]));
};

/**
 * Notes every statement that a task sends.
 *
 * @param {Api} api - The API
 * @param {() => Promise<unknown>} task - What to watch
 * @returns {Promise<Statement[]>} The statements
 */
const statementsOf = async ({ store }, task) => {
  /** @type {Statement[]} */
  const statements = [];
  const { all, get, run } = store;
  /**
   * @template {(sql: string, params?: SqlValue[]) => Promise<unknown>} T
   * @param {T} query - A query method
   * @returns {T} The same, noting what it is asked
   */
  const noted = query =>
    /** @type {T} */ (
      (sql, params = []) => {
        statements.push({ sql, params });
        return query(sql, params);
      }
    );
  Object.assign(store, { all: noted(all), get: noted(get), run: noted(run) });
  try {
    await task();
  } finally {
    Object.assign(store, { all, get, run });
  }
  return statements;
};

/**
 * Reads each page once, as an owner and as somebody who sees one project.
 *
 * @param {StoreDriver} driver - The database
 * @param {number} rows - How many rows there are of everything
 * @param {(read: { reader: string, page: string, statements: Statement[] }, api: Api) => Promise<void> | void} visit
 * - Takes what a page asked
 * @returns {Promise<void>}
 */
const readPages = async (driver, rows, visit) => {
  await using api = await buildApi({ driver });
  const { headers, projectId } = await fillEverything(api, rows);
  // The daemon keeps them in memory.
  await api.services.settings.getAll();
  let host = 0;

  for (const [reader, sent] of Object.entries(headers)) {
    for (const page of PAGES) {
      let status = 0;
      const statements = await statementsOf(api, async () => {
        host += 1;
        const answer = await api.server.app.inject({
          url: `/api/v1${page.replace(':id', projectId)}`,
          headers: sent,
          remoteAddress: `198.51.100.${host}`,
        });
        status = answer.statusCode;
      });
      const allowed = reader === 'owner' ? [200] : [200, 403];
      assert.ok(allowed.includes(status), `${page} answered ${status}`);
      await visit({ reader, page, statements }, api);
    }
  }
};

/**
 * Finds the exception for a statement, and notes that it is needed.
 *
 * @template {{ sql: RegExp, pages?: RegExp }} T
 * @param {T[]} exceptions - The known ones
 * @param {Set<T>} needed - Those needed so far
 * @param {{ page: string, sql: string }} found - The page and its statement
 * @returns {boolean} Whether there is one
 */
const isKnown = (exceptions, needed, { page, sql }) => {
  const known = exceptions.find(
    item => item.sql.test(sql) && (!item.pages || item.pages.test(page))
  );
  if (known) {
    needed.add(known);
  }
  return known !== undefined;
};

describe('the queries of a page', () => {
  it('count as reading a large table whole unless a limit ends the read', async () => {
    await using api = await buildApi({ driver: 'sqlite' });
    const all = [
      'SELECT provider, COUNT(*) AS n FROM usage GROUP BY provider LIMIT ?',
      'SELECT state, id FROM jobs GROUP BY state LIMIT ?',
      'SELECT DISTINCT node_id FROM events WHERE node_id <> ? LIMIT ?',
      'SELECT AVG(cpu_pct) AS usual FROM samples LIMIT ?',
      'SELECT * FROM events ORDER BY data LIMIT ?',
      'SELECT * FROM events WHERE id > (SELECT id FROM nodes LIMIT ?)+0 OR level = ?',
      'SELECT * FROM nodes WHERE id IN (SELECT node_id FROM usage) LIMIT ?',
    ];
    const some = [
      'SELECT * FROM events ORDER BY id DESC LIMIT ?',
      'SELECT * FROM events WHERE data <> ? ORDER BY id LIMIT ? OFFSET ?',
      'SELECT * FROM audit ORDER BY at DESC, id DESC LIMIT ?',
      'SELECT * FROM nodes',
    ];

    for (const [whole, statements] of /** @type {const} */ ([
      [true, all],
      [false, some],
    ])) {
      for (const sql of statements) {
        const params = [...sql.matchAll(/\?/g)].map(() => 1);
        const steps = await wholeReads(api.store, { sql, params });
        assert.equal(steps.length > 0, whole, sql);
      }
    }
  });

  for (const driver of DRIVERS) {
    it(`are as many with ${MANY} rows of everything as with ${FEW} (${driver})`, async () => {
      /** @type {Map<string, Map<string, number>>} */
      const few = new Map();
      /** @type {string[]} */
      const grows = [];
      /** @type {Set<typeof GROWS[number]>} */
      const needed = new Set();

      await readPages(driver, FEW, ({ reader, page, statements }) => {
        few.set(`${reader} ${page}`, countByText(statements));
      });
      await readPages(driver, MANY, ({ reader, page, statements }) => {
        const before = few.get(`${reader} ${page}`);
        const added = [];
        let more = 0;
        for (const [sql, now] of countByText(statements)) {
          const then = before?.get(sql) ?? 0;
          before?.delete(sql);
          const known = now > then && isKnown(GROWS, needed, { page, sql });
          more += known ? Math.max(0, now - then - (MANY - FEW)) : now - then;
          if (now > then) {
            added.push(`${then} to ${now} x ${sql}`);
          }
        }
        // One statement may take the place of another.
        for (const gone of before?.values() ?? []) {
          more -= gone;
        }
        if (more > 0) {
          grows.push(`${page} (${reader}): ${added.join('; ')}`);
        }
      });

      assert.deepEqual(grows, []);
      const unneeded = GROWS.filter(item => !needed.has(item));
      assert.deepEqual(unneeded, [], 'take these exceptions out');
    });
  }

  it('read no large table whole on SQLite', async () => {
    /** @type {string[]} */
    const scans = [];
    /** @type {Set<typeof SCANS[number]>} */
    const needed = new Set();

    await readPages('sqlite', FEW, async ({ page, statements }, { store }) => {
      const reads = new Map(
        statements
          .filter(({ sql }) => /^\s*(?:SELECT|WITH)\b/.test(sql))
          .map(({ sql, params }) => [textOf(sql), { sql, params }])
      );
      for (const [text, statement] of reads) {
        const whole = await wholeReads(store, statement);
        if (whole.length && !isKnown(SCANS, needed, { page, sql: text })) {
          scans.push(`${page}: ${whole} in ${text}`);
        }
      }
    });

    assert.deepEqual(scans, []);
    const unneeded = SCANS.filter(item => !needed.has(item));
    assert.deepEqual(unneeded, [], 'take these exceptions out');
  });
});
