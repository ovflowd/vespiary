import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

/** @import { Store } from '../types.d.ts' */

const sha = 'a'.repeat(40);

/** What a series may hold, and its blockers per round, reports and declined. */
const SERIES = /** @type {[string, unknown, unknown][]} */ ([
  ['nothing', {}, [[], 0, 0]],
  ['no-rounds', { history: [] }, [[], 0, 0]],
  ['no-history', { history: null }, [[], 0, 0]],
  ['no-objects', { history: ['text', 3, null] }, [[], 0, 0]],
  [
    'rounds',
    {
      history: [
        { reviewedSha: sha, blockers: ['one', 'two'] },
        { reviewedSha: sha, blockers: [], declined: false },
        { blockers: ['not reviewed'] },
        { reviewedSha: '', blockers: ['no commit'] },
        { reviewedSha: null, blockers: [], declined: true },
        { blockers: [], declined: false },
        { reviewedSha: sha, blockers: [{ nested: ['x'] }], declined: true },
      ],
    },
    [[2, 0, 1], 5, 2],
  ],
  // An older version stored these, and PostgreSQL refuses to read them.
  [
    'odd-text',
    {
      history: [
        { reviewedSha: sha, blockers: ['\0', '\ud800', String.raw`\u0000`] },
      ],
    },
    [[3], 1, 0],
  ],
]);

/**
 * @param {Store} store - The store
 * @param {string} id - The job
 * @param {string | null} [data] - Its series
 */
const insert = async (store, id, data = null) => {
  await store.run(
    `INSERT INTO jobs(id,project_id,title,prompt,kind,provider,mode,rank,state,max_attempts,created_by,created_at,updated_at,review_data)
VALUES(?,'demo','work','task','agent','codex','ro',1,'queued',1,'tester',1,1,?)`,
    [id, data]
  );
};

/**
 * @param {Store} store - The store
 * @returns {Promise<[string, unknown][]>} What it keeps of each series
 */
const kept = async store => {
  const rows = await store.all(
    'SELECT id, review_counts FROM jobs ORDER BY id'
  );
  return rows.map(row => [
    String(row.id),
    row.review_counts === null ? null : JSON.parse(String(row.review_counts)),
  ]);
};

const expected = SERIES.map(([id, , counts]) => [id, counts]).toSorted();

for (const driver of DRIVERS) {
  it(`counts the rounds of a stored series (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const { store } = t;
    const place = MIGRATIONS.findIndex(({ id }) => id === '104_page_sums');
    await migrate(store, { migrations: MIGRATIONS.slice(0, place) });
    for (const [id, data] of SERIES) {
      await insert(store, id, JSON.stringify(data));
    }
    await migrate(store);
    const counts = await kept(store);
    assert.deepEqual(counts, expected);
  });

  it(`counts the rounds again with every change of a series (${driver})`, async () => {
    await using t = await createTestStore(driver);
    const { store } = t;
    await insert(store, 'none');
    await insert(store, 'new', JSON.stringify(SERIES[4]?.[1]));
    for (const [id] of SERIES) {
      await insert(store, id);
    }
    const before = await kept(store);
    assert.deepEqual(
      before.filter(([, counts]) => counts !== null),
      [['new', SERIES[4]?.[2]]]
    );
    for (const [id, data] of SERIES) {
      const { changes } = await store.run(
        'UPDATE jobs SET review_data=? WHERE id=?',
        [JSON.stringify(data), id]
      );
      assert.equal(changes, 1);
    }
    await store.run("UPDATE jobs SET title='other'");
    const after = await kept(store);
    assert.deepEqual(
      after.filter(([id]) => id !== 'none' && id !== 'new'),
      expected
    );
    await store.run("UPDATE jobs SET review_data=NULL WHERE id='rounds'");
    const emptied = await kept(store);
    assert.deepEqual(Object.fromEntries(emptied).rounds, [[], 0, 0]);
  });
}

it('prepares the numbers while an older leader reads and writes (postgres)', async t => {
  if (!DRIVERS.includes('postgres')) {
    t.skip('no PostgreSQL');
    return;
  }
  await using test = await createTestStore('postgres', { migrate: false });
  const { store } = test;
  const place = MIGRATIONS.findIndex(({ id }) => id === '104_page_sums');
  await migrate(store, { migrations: MIGRATIONS.slice(0, place) });
  await insert(store, 'job', '{}');

  const jobsRead = Promise.withResolvers();
  const usageRead = Promise.withResolvers();
  const migrating = Promise.withResolvers();
  const writer = store.tx(async db => {
    await db.get('SELECT title FROM jobs');
    jobsRead.resolve(undefined);
    await waitUntil(() =>
      db.get(
        "SELECT 1 FROM pg_locks WHERE relation='jobs'::regclass AND NOT granted"
      )
    );
    migrating.resolve(undefined);
    await db.run('UPDATE jobs SET review_data=?', [
      JSON.stringify(SERIES[4]?.[1]),
    ]);
    await db.run(
      "INSERT INTO usage(id,job_id,node_id,provider,role,at) VALUES('new','job','node','codex','swarm',1)"
    );
  });
  // The usage page by fix reads the usage before the jobs.
  const reader = store.tx(async db => {
    await db.get('SELECT id FROM usage');
    usageRead.resolve(undefined);
    await migrating.promise;
    await db.get('SELECT title FROM jobs');
  });
  await Promise.all([jobsRead.promise, usageRead.promise]);
  const [applied] = await Promise.all([migrate(store), writer, reader]);
  assert.equal(applied[0], '104_page_sums');
  const counts = await kept(store);
  assert.deepEqual(counts, [['job', SERIES[4]?.[2]]]);
});
