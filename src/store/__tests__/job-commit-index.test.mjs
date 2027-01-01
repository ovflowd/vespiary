/** @import { SqlValue, Store } from '#store/types.d.ts' */
/** @import { QueueDeps } from '#services/types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { writersOf } from '#services/merge-policy.mjs';
import { fleetReader, leftToOthers } from '#services/queue/own-review.mjs';
import { workBases } from '#services/work-base.mjs';
import { sqlList } from '#store/sql.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const COMMIT = 'c'.repeat(40);

/** Many jobs of one project, each on its own commit.
 * @param {Store} store - Job history
 * @param {string} id - Job to copy */
async function fill(store, id) {
  const row = await store.get('SELECT * FROM jobs WHERE id = ?', [id]);
  const copies = Array.from({ length: 400 }, (_, n) => ({
    ...row,
    id: `j_fill${n}`,
    mode: 'rw',
    state: 'succeeded',
    metadata: JSON.stringify({ commit: n.toString().padStart(40, '0') }),
  }));
  const columns = Object.keys(row ?? {});
  for (const copy of copies) {
    const values = columns.map(column => {
      const value = /** @type {Record<string,unknown>} */ (copy)[column];
      return value !== null && typeof value === 'object'
        ? JSON.stringify(value)
        : /** @type {SqlValue} */ (value);
    });
    await store.run(
      `INSERT INTO jobs (${columns}) VALUES ${sqlList(values)}`,
      values
    );
  }
  await store.run('ANALYZE jobs');
}

for (const driver of DRIVERS) {
  describe(`who made a commit (${driver})`, () => {
    it('is found without reading every job of the project', async () => {
      await using t = await createTestServices({ driver });
      const project = await createProject(t.services);
      const { id } = await t.services.queue.enqueue(
        { project: project.id, title: 'work', prompt: 'edit', baseRef: COMMIT },
        { by: 'person:a' }
      );
      /** @type {[string,SqlValue[]][]} */
      const asked = [];
      const read = t.store.all.bind(t.store);
      t.store.all = async (sql, params) => {
        if (sql.includes("metadata ->> 'commit'")) {
          asked.push([sql, [...(params ?? [])]]);
        }
        const rows = await read(sql, params);
        return rows;
      };
      const deps = /** @type {QueueDeps} */ (
        /** @type {unknown} */ ({ store: t.store, clock: t.clock })
      );

      await writersOf(deps, project.id, COMMIT);
      await workBases(deps, project, [id]);
      await leftToOthers(
        deps,
        { kind: 'review', parent_id: id, project_id: project.id },
        {
          request: { nodeId: 'far', noFileProjects: true },
          fleet: fleetReader(deps),
        }
      );

      // PostgreSQL plans from what it knows about the rows.
      if (driver === 'postgres') {
        await fill(t.store, id);
      }
      assert.equal(asked.length, 3);
      for (const [sql, params] of asked) {
        const explain =
          driver === 'postgres' ? 'EXPLAIN' : 'EXPLAIN QUERY PLAN';
        const plan = await read(`${explain} ${sql}`, params);
        assert.match(JSON.stringify(plan), /jobs_commit\b/, sql);
      }
    });
  });
}
