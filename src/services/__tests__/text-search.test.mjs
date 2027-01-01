import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { backfill } from '#store/migrations/103_text_search.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { whereClause } from '#store/sql.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestStore, DRIVERS, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  foundJobs,
  hasSearchIndex,
  jobSearch,
  jobSearchAmong,
} from '../job-search.mjs';
import { createLogsService } from '../logs/index.mjs';

/** @import { Queryable, Store } from '#store/types.d.ts' */
/** @import { TestServices, TestStore } from '#test/types.d.ts' */
/** @import { LogQuery, SqlCondition } from '../types.d.ts' */

/** Where `lower` changes the letters, or an index might lose the text. */
const PROMPTS = [
  'Fix the retry of the queue',
  'ŁÓDŹ and ALİ met at the Straße, ΟΔΟΣ, Ꭰ and Ა',
  `${'long '.repeat(4000)}and the needle at its end`,
  'half 50% of snake_case and C:\\temp, "quoted" \'too\'',
  'emoji 😀😀 and a tab\there',
  'line one\nline two',
  'K as the sign for kelvin: K',
  'x',
];

/**
 * A filter of jobs.
 *
 * @param {string} id - A project
 * @returns {SqlCondition} The condition keeping its jobs
 */
const of = id => ['project_id = ?', id];

const TEXTS = [
  'retry',
  'RETRY',
  'the',
  'e r',
  'łódź',
  'ŁÓDŹ',
  'ali',
  'ALİ',
  'straße',
  'οδος',
  'οδοσ',
  'ΟΔΟΣ',
  'ꭰ',
  'ა',
  'at its end',
  'long long',
  '50%',
  '%',
  '_',
  'e_c',
  '\\temp',
  '\\',
  '"quoted"',
  '"',
  "'too'",
  '😀',
  '😀😀',
  '\t',
  'one\nline',
  'kel',
  'k',
  'K',
  'x',
  'th',
  're\0try',
  '\0',
  'nothing like it',
  'AND',
  'ret*',
  'ret OR xyz',
  'j_',
  'feat/',
  'zz',
];

for (const driver of DRIVERS) {
  describe(`search of jobs (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {string[]} */
    let jobs;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      jobs = [];

      for (const name of ['app', 'other']) {
        await t.services.projects.create({
          name,
          sourceKind: 'path',
          source: `/srv/${name}`,
        });
      }

      for (const [index, prompt] of PROMPTS.entries()) {
        const job = await t.services.queue.enqueue(
          { project: 'app', title: `Job ${index}`, prompt },
          { by: 'test' }
        );
        jobs.push(job.id);
      }
      await t.store.run("UPDATE jobs SET branch = 'Feat/One' WHERE id = ?", [
        String(jobs[3]),
      ]);
    });

    afterEach(() => t.cleanup());

    /**
     * The jobs a search finds.
     *
     * @param {string} q - The text
     * @returns {Promise<string[]>} Their ids, newest first
     */
    const search = async q => {
      const { jobs: found, total } = await t.services.jobs.page({ q });
      assert.equal(total, found.length, q);

      return found.map(job => job.id);
    };

    it('finds what reading every job finds', async () => {
      for (const q of TEXTS) {
        const { where, params } = whereClause([jobSearch(q)]);
        const read = await t.store.all(
          `SELECT id FROM jobs ${where} ORDER BY id DESC`,
          params
        );
        const found = await search(q);
        assert.deepEqual(
          found,
          read.map(row => row.id),
          JSON.stringify(q)
        );
      }
    });

    it('finds the text after a NUL', async () => {
      const job = await t.services.queue.enqueue(
        { project: 'app', title: 'Job', prompt: 'before\0behind it' },
        { by: 'test' }
      );

      for (const q of ['before', 'behind']) {
        const found = await search(q);
        assert.deepEqual(found, [job.id], q);
        // Few jobs are read, without the index.
        const own = await t.services.jobs.page({ q, project: 'app' });
        assert.deepEqual(
          own.jobs.map(({ id }) => id),
          [job.id],
          q
        );
      }
    });

    it('follows a new title, branch and prompt, and a deleted job', async () => {
      const [first, , , fourth] = jobs;
      await t.store.run(
        "UPDATE jobs SET title = 'Zebra', branch = 'Lion/1', prompt = 'Giraffe' WHERE id = ?",
        [String(first)]
      );

      for (const q of ['zebra', 'LION/1', 'giraffe']) {
        const found = await search(q);
        assert.deepEqual(found, [first], q);
      }
      const former = await search('retry');
      assert.deepEqual(former, []);
      const branch = await search('feat/one');
      assert.deepEqual(branch, [fourth]);

      await t.store.run('DELETE FROM jobs WHERE id = ?', [String(first)]);
      for (const q of ['zebra', 'LION/1', 'giraffe']) {
        const found = await search(q);
        assert.deepEqual(found, [], q);
      }
    });

    it('previews and deletes what a search finds', async () => {
      await t.store.run("UPDATE jobs SET state = 'succeeded'");
      const target = /** @type {const} */ ({ all: true, q: 'long long' });
      const { count, expected } = await t.services.jobs.preview(target);
      assert.equal(count, 1);
      const { ids } = await t.services.jobs.remove(
        { ...target, expected },
        { by: 'test' }
      );
      assert.deepEqual(ids, [jobs[2]]);
      const left = await search('long long');
      assert.deepEqual(left, []);
    });

    it('counts only the jobs of the projects asked for', async () => {
      const other = await t.services.projects.get('other');
      const own = await t.services.queue.enqueue(
        { project: 'other', title: 'Mine', prompt: 'the retry' },
        { by: 'test' }
      );
      const page = await t.services.jobs.page({
        q: 'retry',
        projectIds: [other.id],
        limit: 1,
      });
      assert.deepEqual(
        page.jobs.map(job => job.id),
        [own.id]
      );
      assert.equal(page.total, 1);
      assert.equal(page.offset, 0);
      const older = await t.services.jobs.page({
        q: 'retry',
        projectIds: [other.id],
        before: own.id,
      });
      assert.deepEqual(older, { jobs: [], total: 1, offset: 1 });
      const hidden = await t.services.jobs.page({
        q: 'needle',
        projectIds: [other.id],
      });
      assert.deepEqual(hidden, { jobs: [], total: 0, offset: 0 });
      const nothing = await t.services.jobs.page({
        q: 'retry',
        projectIds: [],
      });
      assert.equal(nothing.total, 0);
    });

    it('pages with cursors and offsets like a list without a text', async () => {
      for (const query of [
        { limit: 2 },
        { limit: 2, offset: 3 },
        { offset: 99 },
        { limit: 2, before: jobs[4] },
        { limit: 2, after: jobs[4] },
        { before: jobs[0] },
        { after: jobs.at(-1) },
      ]) {
        const plain = await t.services.jobs.page(query);
        const found = await t.services.jobs.page({ ...query, q: 'job' });
        assert.deepEqual(found, plain, JSON.stringify(query));
      }
    });

    it('gives each job all that a list without a text gives it', async () => {
      const [work, review] = jobs;
      await t.store.run(
        "UPDATE jobs SET kind = 'review', review_root = ? WHERE id = ?",
        [String(work), String(review)]
      );
      await t.services.queue.enqueue(
        { project: 'app', title: 'Job below', prompt: 'p', parentId: work },
        { by: 'test' }
      );
      const { job: held } = await t.services.runners.holdJob(
        { project: 'app', title: 'Job held', prompt: 'p' },
        { by: 'token:orchestrator' },
        { requestIds: ['rq_one'], timeoutSec: 600 }
      );

      const plain = await t.services.jobs.list();
      const listed = await t.services.jobs.list({ q: 'job' });
      const paged = await t.services.jobs.page({ q: 'job' });
      const few = await t.services.jobs.page({ q: 'job', project: 'app' });

      const byId = new Map(plain.map(job => [job.id, job]));
      assert.equal(byId.get(held.id)?.waits?.length, 1);
      assert.equal(byId.get(String(work))?.children?.length, 1);
      assert.equal(byId.get(String(review))?.autopilot?.rootTitle, 'Job 0');
      assert.deepEqual(listed, plain);
      assert.deepEqual(paged.jobs, plain);
      assert.deepEqual(few.jobs, plain);
    });

    it('reads the few jobs of a small project, and looks among many in the index', async () => {
      const other = await t.services.projects.get('other');
      const app = await t.services.projects.get('app');
      const own = await t.services.queue.enqueue(
        { project: 'other', title: 'Mine', prompt: 'the retry of ŁÓDŹ' },
        { by: 'test' }
      );
      await t.store.run(
        `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
         INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank, state, max_attempts, created_by, created_at, updated_at)
         SELECT 'j_many' || i, ?, 'Many', 'a RETRY ' || i, 'agent', 'claude', 'rw', 1, 'succeeded', 1, 'test', 1, 1 FROM n`,
        [app.id]
      );
      const [few] = /** @type {[string]} */ (
        await jobSearchAmong(t.store, 'retry', [of(other.id)])
      );
      assert.match(few, /LOWER\(prompt\) LIKE/);
      assert.doesNotMatch(few, /job_prompts/);

      for (const filters of [[], [null], [of(app.id)]]) {
        const [sql] = /** @type {[string]} */ (
          await jobSearchAmong(t.store, 'retry', filters)
        );
        assert.match(
          sql,
          /^id IN \(SELECT job_id FROM job_search .*job_prompts/
        );
      }

      for (const q of ['retry', 'ŁÓDŹ', 're', 'zz']) {
        for (const project of [other, app]) {
          const { where, params } = whereClause([of(project.id), jobSearch(q)]);
          const read = await t.store.all(
            `SELECT id FROM jobs ${where} ORDER BY id DESC`,
            params
          );
          const page = await t.services.jobs.page({
            q,
            projectIds: [project.id],
            limit: 5,
          });
          assert.equal(page.total, read.length, q);
          assert.deepEqual(
            page.jobs.map(job => job.id),
            read.slice(0, 5).map(row => row.id),
            q
          );
        }
      }
      const mine = await t.services.jobs.page({
        q: 'retry',
        projectIds: [other.id],
      });
      assert.deepEqual(
        mine.jobs.map(job => job.id),
        [own.id]
      );
    });

    it('reads the index, not every prompt', async () => {
      const [sql, ...params] = foundJobs(t.store, 'needle');

      if (driver === 'sqlite') {
        const plan = await t.store.all(`EXPLAIN QUERY PLAN ${sql}`, params);
        const steps = plan.map(row => row.detail).join('\n');
        assert.match(steps, /SCAN job_prompts VIRTUAL TABLE INDEX/);
        assert.doesNotMatch(steps, /SCAN jobs/);
        return;
      }

      // With so few rows PostgreSQL would rather read them all.
      const plan = await t.store.tx(async db => {
        await db.exec('SET LOCAL enable_seqscan = off');
        const steps = await db.all(`EXPLAIN ${sql}`, params);
        return steps;
      });
      assert.match(
        plan.map(row => row['QUERY PLAN']).join('\n'),
        /Bitmap Index Scan on job_prompts_text/
      );
    });

    it('fills the index with the jobs there are', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const index = MIGRATIONS.findIndex(m => m.id === '103_text_search');
      await migrate(store, { migrations: MIGRATIONS.slice(0, index) });
      await store.run(
        `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank, state, max_attempts, created_by, created_at, updated_at)
         VALUES ('j_old', 'p', 'Before', 'From BEFORE the Úpdate', 'agent', 'claude', 'rw', 1, 'succeeded', 1, 'test', 1, 1)`
      );
      await migrate(store);

      for (const q of ['úpdate', 'before', 'j_old']) {
        const [sql, ...params] = foundJobs(store, q);
        const found = await store.all(sql, params);
        assert.deepEqual(
          found.map(row => row.job_id),
          ['j_old'],
          q
        );
      }
    });
  });

  describe(`search of the log (${driver})`, () => {
    /** @type {TestServices} */
    let t;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      // More events than a search reads before it asks the index.
      const numbers = `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000)`;
      const json = driver === 'postgres' ? '::jsonb' : '';
      await t.store.run(
        `${numbers} INSERT INTO events (at, type, node_id, subject_kind, subject_id, data, level)
         SELECT i, 'log', 'n', CASE WHEN i = 20 THEN 'request' ELSE 'job' END, 's',
           (CASE WHEN i IN (10, 20) THEN '{"msg":"a Rare word"}'
             WHEN i % 100 = 0 THEN '{"msg":"a common word"}' ELSE '{"msg":"plain"}' END)${json}, 20
         FROM n`
      );
      await t.store.run(
        `INSERT INTO audit (id, at, actor, via, action, target) VALUES ('au_1', 15, 'Rare', 'cli', 'test', 't')`
      );
    });

    afterEach(() => t.cleanup());

    it('finds a rare text in old events, those of requests too', async () => {
      const page = await t.services.logs.list({
        q: 'rare',
        includeAudit: true,
      });
      assert.deepEqual(
        page.entries.map(entry => [entry.source, entry.at]),
        [
          ['event', 20],
          ['audit', 15],
          ['event', 10],
        ]
      );
      const older = await t.services.logs.list({
        q: 'rare',
        before: '20:event:20',
      });
      assert.deepEqual(
        older.entries.map(entry => entry.at),
        [10]
      );
    });

    it('pages through a common text without losing or repeating one', async () => {
      const expected = Array.from({ length: 60 }, (_, i) => (60 - i) * 100);
      for (const limit of [1, 7, 60]) {
        /** @type {number[]} */
        const seen = [];
        /** @type {string | null | undefined} */
        let before;
        do {
          /** @type {LogQuery} */
          const query = { q: 'COMMON', limit, ...(before && { before }) };
          const page = await t.services.logs.list(query);
          seen.push(...page.entries.map(entry => entry.at));
          before = page.next;
        } while (before);
        assert.deepEqual(seen, expected, `${limit}`);
      }
    });

    it('leaves the index alone where it is not needed', async () => {
      /** @type {string[]} */
      const read = [];
      const store = /** @type {Store} */ ({
        ...t.store,
        all: (sql, params = []) => {
          read.push(sql);

          return t.store.all(sql, params);
        },
      });
      const logs = createLogsService(/** @type {any} */ ({ store }));

      // The index would find nearly every event, for the filter to drop.
      const none = await logs.list({ q: 'plain', nodeId: 'nobody' });
      assert.deepEqual(none.entries, []);
      assert.doesNotMatch(read.join('\n'), /UNION ALL/);

      // Its first look covers the time asked for.
      read.length = 0;
      const recent = await logs.list({ q: 'rare', since: 5000 });
      assert.deepEqual(recent.entries, []);
      assert.equal(read.length, 1);

      const old = await logs.list({ q: 'plain', until: 5 });
      assert.deepEqual(
        old.entries.map(entry => entry.at),
        [5, 4, 3, 2, 1]
      );
    });

    it('reads no audit entry older than a full page of events', async () => {
      /** @type {unknown[][]} */
      const audit = [];
      const store = /** @type {Store} */ ({
        ...t.store,
        all: (sql, params = []) => {
          if (sql.includes('FROM audit')) {
            audit.push([sql, ...params]);
          }

          return t.store.all(sql, params);
        },
      });
      const logs = createLogsService(/** @type {any} */ ({ store }));
      const page = await logs.list({
        q: 'plain',
        limit: 10,
        includeAudit: true,
      });
      assert.equal(page.entries.length, 10);
      const [[sql, since] = []] = audit;
      assert.match(String(sql), /WHERE at >= \?/);
      assert.equal(since, 5989);
    });
  });
}

describe('the words of deleted jobs (sqlite)', () => {
  it('leave the index for good', async () => {
    await using t = await createTestServices();
    await t.services.projects.create({
      name: 'app',
      sourceKind: 'path',
      source: '/srv/app',
    });
    /** @type {string[]} */
    const ids = [];
    for (const prompt of ['the qzjxv word', 'the qzjxv word', 'also kept']) {
      const job = await t.services.queue.enqueue(
        { project: 'app', title: 'Job', prompt },
        { by: 'test' }
      );
      ids.push(job.id);
    }
    /** @returns {Promise<boolean>} Whether the word is in the index */
    const written = async () => {
      const rows = await t.store.all('SELECT block FROM job_prompts_data');

      return rows.some(({ block }) => Buffer.from(block).includes('qzj'));
    };
    const before = await written();
    assert.equal(before, true);

    await t.store.run("UPDATE jobs SET prompt = 'edited' WHERE id = ?", [
      String(ids[0]),
    ]);
    await t.services.queue.cancel(String(ids[1]), { by: 'test' });
    await t.services.jobs.removeOne(String(ids[1]), { by: 'test' });
    const noted = await written();
    assert.equal(noted, true, 'FTS5 only notes a deleted row');

    await t.services.jobs.forgetDeleted();
    const after = await written();
    assert.equal(after, false);
    const rows = await t.store.all('SELECT job_id FROM job_search ORDER BY id');
    assert.deepEqual(
      rows.map(row => row.job_id),
      [ids[2], ids[0]]
    );
    const kept = await t.services.jobs.page({ q: 'kept' });
    assert.equal(kept.jobs[0]?.id, ids[2]);
    // Nothing is left to do.
    await t.services.jobs.forgetDeleted();
  });

  it('wait until the index is worth rewriting, for a day at most', async () => {
    await using t = await createTestServices();
    await t.store.run(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
       INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank, state, max_attempts, created_by, created_at, updated_at)
       SELECT 'j_' || i, 'p', 'T', 'a prompt', 'agent', 'claude', 'rw', 1, 'succeeded', 1, 'test', 1, 1 FROM n`
    );
    /** @returns {Promise<unknown>} How many deleted jobs wait */
    const waiting = async () => {
      await t.services.jobs.forgetDeleted();
      const row = await t.store.get(
        'SELECT COUNT(*) AS n FROM job_search WHERE job_id IS NULL'
      );

      return row?.n;
    };

    await t.store.run("DELETE FROM jobs WHERE id IN ('j_1', 'j_2')");
    const few = await waiting();
    assert.equal(few, 2);
    await t.store.run("DELETE FROM jobs WHERE id = 'j_3'");
    const enough = await waiting();
    assert.equal(enough, 0);

    await t.store.run("DELETE FROM jobs WHERE id = 'j_4'");
    const one = await waiting();
    assert.equal(one, 1);
    await t.store.run('UPDATE job_search SET gone_at = gone_at - 86400');
    const later = await waiting();
    assert.equal(later, 0);
  });
});

describe(
  'the search index beside a member that still runs (postgres)',
  { skip: !DRIVERS.includes('postgres') },
  () => {
    /** @type {TestStore} */
    let t;

    beforeEach(async () => {
      t = await createTestStore('postgres', { migrate: false });
      const index = MIGRATIONS.findIndex(m => m.id === '103_text_search');
      await migrate(t.store, { migrations: MIGRATIONS.slice(0, index) });
      await t.store.run(
        `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank, state, max_attempts, created_by, created_at, updated_at)
         VALUES ('j_one', 'p', 'T', 'a prompt', 'agent', 'claude', 'rw', 1, 'queued', 1, 'test', 1, 1)`
      );
    });

    afterEach(() => t.cleanup());

    /**
     * Migrates while a transaction is open that goes on once the migration
     * waits for it.
     *
     * @param {string} first - What the transaction does before
     * @param {string} last - And after
     * @returns {Promise<string[]>} The migrations applied
     */
    const migrateBeside = async (first, last) => {
      const begun = Promise.withResolvers();
      const member = t.store.tx(async db => {
        await db.all(first);
        begun.resolve(undefined);
        await waitUntil(() =>
          db.get(
            'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))'
          )
        );
        await db.run(last);
      });
      await begun.promise;
      const [applied] = await Promise.all([migrate(t.store), member]);

      return applied;
    };

    it('waits for a job that a transaction has locked and then writes', async () => {
      const applied = await migrateBeside(
        "SELECT id FROM jobs WHERE id = 'j_one' FOR UPDATE",
        "UPDATE jobs SET title = 'Renamed' WHERE id = 'j_one'"
      );
      assert.equal(applied[0], '103_text_search');
      const row = await t.store.get('SELECT title FROM job_search');
      assert.equal(row?.title, 'renamed');
    });

    it('waits for a transaction that writes its events last', async () => {
      const applied = await migrateBeside(
        "INSERT INTO audit (id, at, actor, via, action) VALUES ('au_one', 1, 'a', 'cli', 'test')",
        "INSERT INTO events (at, type, node_id, data, level) VALUES (1, 'log', 'n', '{}', 20)"
      );
      assert.equal(applied[0], '103_text_search');
      const indexed = await hasSearchIndex(t.store);
      assert.equal(indexed, true);
    });
  }
);

describe(
  'a PostgreSQL without pg_trgm',
  { skip: !DRIVERS.includes('postgres') },
  () => {
    it('searches as before, and gets its indexes once it is there', async () => {
      await using t = await createTestServices({ driver: 'postgres' });
      const { store } = t;
      await t.services.projects.create({
        name: 'app',
        sourceKind: 'path',
        source: '/srv/app',
      });
      const job = await t.services.queue.enqueue(
        { project: 'app', title: 'Job', prompt: 'Find the Needle' },
        { by: 'test' }
      );
      await store.exec('DROP INDEX job_prompts_text, events_text, audit_text');
      /** @type {Queryable} */
      const without = {
        ...store,
        exec: async sql => {
          assert.match(sql, /EXCEPTION WHEN OTHERS/);
        },
        get: async () => undefined,
      };
      const context = /** @type {const} */ ({ driver: 'postgres', now: 1 });
      await backfill(without, context);
      const indexed = await hasSearchIndex(store);
      assert.equal(indexed, false);
      const found = await t.services.jobs.page({ q: 'needle' });
      assert.equal(found.jobs[0]?.id, job.id);
      const logged = await t.services.logs.list({ q: 'job.queued' });
      assert.equal(logged.entries.length, 1);

      await store.tx(db => backfill(db, context));
      const again = await hasSearchIndex(store);
      assert.equal(again, true);
    });

    it('starts with a role that may not use the extension', async t => {
      const url = new URL(String(PG_URL));
      const admin = openStore({ driver: 'postgres', url: url.href });
      const name = `vsp_search_${process.pid}`;
      const allowed = await admin.get(
        'SELECT rolsuper FROM pg_roles WHERE rolname = current_user'
      );

      if (!allowed?.rolsuper) {
        await admin.close();
        t.skip('needs a superuser');
        return;
      }

      await admin.exec(`CREATE DATABASE ${name}`);
      await admin.exec(`CREATE ROLE ${name} LOGIN PASSWORD 'made-up'`);
      url.pathname = `/${name}`;
      const inside = openStore({ driver: 'postgres', url: url.href });
      url.username = name;
      url.password = 'made-up';
      const store = openStore({ driver: 'postgres', url: url.href });

      try {
        await inside.exec(`CREATE SCHEMA ${name} AUTHORIZATION ${name}`);
        await inside.exec('CREATE SCHEMA extensions');
        await inside.exec('CREATE EXTENSION pg_trgm SCHEMA extensions');
        await migrate(store);
        const without = await hasSearchIndex(store);
        assert.equal(without, false);
        await store.run(
          `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank, state, max_attempts, created_by, created_at, updated_at)
           VALUES ('j_one', 'p', 'T', 'the Needle', 'agent', 'claude', 'rw', 1, 'succeeded', 1, 'test', 1, 1)`
        );

        await inside.exec(`GRANT USAGE ON SCHEMA extensions TO ${name}`);
        await migrate(store);
        const granted = await hasSearchIndex(store);
        assert.equal(granted, true);
        const [sql, ...params] = foundJobs(store, 'needle');
        const found = await store.all(sql, params);
        assert.deepEqual(found, [{ job_id: 'j_one' }]);
      } finally {
        await store.close();
        await inside.close();
        await admin.exec(`DROP DATABASE ${name} WITH (FORCE)`);
        await admin.exec(`DROP ROLE ${name}`);
        await admin.close();
      }
    });

    it('keeps the titles of private chats out of the index', async () => {
      await using t = await createTestServices({ driver: 'postgres' });
      const row = await t.store.get(
        "SELECT pg_get_indexdef('events_text'::regclass) AS definition"
      );
      assert.match(
        String(row?.definition),
        /WHERE \(subject_kind IS DISTINCT FROM 'request'::text\)/
      );
    });
  }
);
