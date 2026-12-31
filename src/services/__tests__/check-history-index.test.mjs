/** @import { Migration, SqlValue } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { sqlList } from '#store/sql.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const ID = '105_check_history_stopped';
const BEFORE = MIGRATIONS.filter(({ id }) => id < '105');

const TESTS = Array.from({ length: 20 }, (_, n) => `test ${n}`);

/** A project whose check stopped 40 jobs, each with 20 failed tests.
 * @param {TestServices} t - Services
 * @returns {Promise<{project:Awaited<ReturnType<typeof createProject>>,jobs:string[]}>} */
async function filled(t) {
  const project = await createProject(t.services);
  const jobs = [];
  for (let n = 0; n < 40; n++) {
    const { id } = await t.services.queue.enqueue(
      { project: project.id, title: `work ${n}`, prompt: 'edit' },
      { by: 'person:a' }
    );
    jobs.push(id);
    const rows = ['', ...TESTS].map(test => [
      project.id,
      'step',
      `${id}.0.1`,
      test,
      'local',
      'npm test',
      '',
      id,
      'n',
      '',
      '',
      0,
      t.clock.now(),
      'failed',
      test ? null : TESTS.length,
    ]);
    await t.store.run(
      `INSERT INTO check_history(project_id,item,run,test,kind,name,folder,job_id,node,branch,event,landed,at,result,failures)
       VALUES ${rows.map(sqlList).join(',')}`,
      rows.flat()
    );
  }
  return { project, jobs };
}

for (const driver of DRIVERS) {
  describe(`the index of what a check stopped (${driver})`, () => {
    it('is added to a filled database, also if a lower number comes later', async () => {
      await using t = await createTestServices({ driver, migrate: false });
      await migrate(t.store, { migrations: BEFORE });
      const { project, jobs } = await filled(t);
      const applied = await migrate(t.store);
      assert.deepEqual(applied, [ID]);
      const [check] = await t.services.checkHistory.overview(project);
      assert.equal(check.stopped, 40);
      const { failures } = await t.services.checkHistory.explain(
        project,
        jobs.slice(0, 2)
      );
      assert.deepEqual(
        failures.map(({ jobId, tests }) => [jobId, tests?.toSorted()]),
        jobs.slice(0, 2).map(id => [id, TESTS.toSorted()])
      );

      /** @type {Migration} */
      const late = {
        id: '103_late',
        sqlite: 'CREATE TABLE late (id TEXT)',
        postgres: 'CREATE TABLE late (id TEXT)',
      };
      const at = MIGRATIONS.findIndex(({ id }) => id === ID);
      const migrations = MIGRATIONS.toSpliced(at, 0, late);
      const then = await migrate(t.store, { migrations });
      assert.deepEqual(then, [late.id]);
      const again = await migrate(t.store, { migrations });
      assert.deepEqual(again, []);
    });

    it('is what both questions use', async () => {
      await using t = await createTestServices({ driver });
      const { project, jobs } = await filled(t);
      if (driver === 'postgres') {
        await t.store.exec('ANALYZE check_history; ANALYZE jobs');
      }
      /** @type {[string,SqlValue[]][]} */
      const asked = [];
      const { all } = t.store;
      t.store.all = (sql, params = []) => {
        asked.push([sql, params]);
        return all(sql, params);
      };
      await t.services.checkHistory.overview(project);
      await t.services.checkHistory.explain(project, jobs.slice(0, 2));
      t.store.all = all;
      const own = asked.filter(([sql]) => /\bs?h?\.landed=0/.test(sql));
      assert.equal(own.length, 2);
      for (const [sql, params] of own) {
        const explain =
          driver === 'postgres' ? 'EXPLAIN' : 'EXPLAIN QUERY PLAN';
        const plan = await t.store.all(`${explain} ${sql}`, params);
        const text = plan
          .map(row => row.detail ?? row['QUERY PLAN'])
          .join('\n');
        assert.match(text, /\bcheck_history_stopped\b/, text);
      }
    });
  });
}
