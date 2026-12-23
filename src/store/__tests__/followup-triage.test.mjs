import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

/** @import {Store} from '../types.d.ts' */

/** Bring a new database to the version before this migration.
 * @param {Store} store - Empty database */
async function before(store) {
  await migrate(store, {
    migrations: MIGRATIONS.filter(({ id }) => id < '078'),
  });
  await store.run(
    "INSERT INTO projects (id, name, source_kind, source, created_at) VALUES ('p', 'demo', 'path', '/srv/demo', 1)"
  );
}

/** @param {Store} store - Database before the migration
 * @param {Record<string,string|number>} values - Columns of one record */
async function insert(store, values) {
  const row = {
    project_id: 'p',
    review_id: 'r',
    head: 'h',
    source_digest: 's',
    reason: 'below-release-bar',
    private_context: 0,
    ...values,
  };
  const names = Object.keys(row);
  await store.run(
    `INSERT INTO review_followups (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    Object.values(row)
  );
}

for (const driver of DRIVERS) {
  it(`never hides a severe report behind a later minor one (${driver})`, async () => {
    await using t = await createTestServices({ driver, migrate: false });
    await before(t.store);
    const now = t.clock.now();
    let count = 0;
    /** @param {string} symbol - Place
     * @param {string} severity - Of this report
     * @param {Record<string,string|number>} [extra] - Other columns */
    const add = async (symbol, severity, extra = {}) => {
      count++;
      await insert(t.store, {
        id: `${symbol}-${count}`,
        work_id: `work-${count}`,
        fingerprint: symbol,
        created_at: now + count,
        finding: JSON.stringify({
          class: 'access-control',
          severity,
          origin: 'out-of-scope',
          reachable: 'ordinary single-user flow',
          location: { file: 'src/a.mjs', symbol, line: 1 },
        }),
        ...extra,
      });
    };
    const owner = { dismissed_at: 5, dismissed_by: 'owner' };
    await add('a-critical', 'critical');
    await add('a-critical', 'medium');
    await add('a-critical', 'low');
    await add('b-dismissed-lower', 'high');
    await add('b-dismissed-lower', 'medium', owner);
    await add('c-dismissed-same', 'high', owner);
    await add('c-dismissed-same', 'high');
    await add('d-private', 'critical', { private_context: 1 });
    await add('d-private', 'low');
    await add('e-queued-lower', 'medium', { job_id: 'j_gone' });
    await add('e-queued-lower', 'critical');
    await migrate(t.store);
    const { followups } = t.services;
    t.clock.advance(2 * MINUTE_MS);
    await followups.tick();
    t.clock.advance(2 * MINUTE_MS);
    await followups.tick();
    const scope = { projects: null, private: true };
    const { items } = await followups.list(scope, {
      dismissed: true,
      limit: 100,
    });
    assert.deepEqual(
      items.map(item => [
        item.fingerprint,
        item.finding.severity,
        item.reports,
        item.dismissedBy,
      ]),
      [
        ['a-critical', 'critical', 3, null],
        ['b-dismissed-lower', 'high', 2, null],
        ['c-dismissed-same', 'high', 2, 'owner'],
        ['d-private', 'critical', 2, null],
        ['e-queued-lower', 'critical', 2, null],
      ]
    );
    const counts = await followups.counts(scope);
    assert.deepEqual(counts, { person: 4, agents: 0 });
    // The repeat a job had taken does not stay open where nobody sees it.
    const left = await t.store.get(
      'SELECT COUNT(*) AS n FROM review_followups WHERE duplicate=1 AND dismissed_at IS NULL'
    );
    assert.equal(Number(left?.n), 0);
    const kept = await t.store.get(
      "SELECT works FROM review_followups WHERE fingerprint='a-critical' AND duplicate=0"
    );
    assert.deepEqual(String(kept?.works).split(',').toSorted(), [
      'work-1',
      'work-2',
      'work-3',
    ]);
  });

  it(`keeps one record per place and an owner's decision about it (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const { store } = t;
    await before(store);
    /** @type {[string, string, number, Record<string, string|number>?][]} */
    const rows = [
      ['old', 'open', 1],
      ['newest', 'open', 3],
      ['middle', 'open', 2],
      ['dismissed', 'decided', 1, { dismissed_at: 5, dismissed_by: 'owner' }],
      ['reported-again', 'decided', 9],
      ['queued', 'running', 1, { job_id: 'j_fix' }],
      ['queued-again', 'running', 2, { job_id: 'j_other' }],
      ['single', 'single', 4],
    ];
    for (const [id, place, at, extra = {}] of rows) {
      await insert(store, {
        id,
        work_id: `work-${id}`,
        fingerprint: place,
        finding: '{}',
        created_at: at,
        ...extra,
      });
    }
    await migrate(store);
    const saved = await store.all(
      'SELECT id, duplicate, reports, created_at, seen_at, dismissed_by, job_id, checked_at FROM review_followups ORDER BY fingerprint, duplicate, id'
    );
    assert.deepEqual(
      saved.map(row => [
        row.id,
        row.duplicate,
        row.reports,
        Number(row.created_at),
        Number(row.seen_at),
        row.dismissed_by ?? row.job_id,
      ]),
      [
        ['dismissed', 0, 2, 1, 9, 'owner'],
        ['reported-again', 1, 1, 9, 9, 'vespiary'],
        ['newest', 0, 3, 1, 3, null],
        ['middle', 1, 1, 2, 2, 'vespiary'],
        ['old', 1, 1, 1, 1, 'vespiary'],
        ['queued-again', 0, 2, 1, 2, 'j_other'],
        ['queued', 1, 1, 1, 1, 'j_fix'],
        ['single', 0, 1, 4, 4, null],
      ]
    );
    assert.ok(saved.every(row => Number(row.checked_at) === 0));
  });
}
