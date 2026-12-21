import assert from 'node:assert/strict';
import { it } from 'node:test';

import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  it(`migrates only daemon-filed decisions to the reserved kind (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const migrations = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex(migration => migration.id === '049_decisions')
    );
    await migrate(t.store, { migrations });
    await t.store.run(
      `INSERT INTO approvals (id, ref, kind, summary, requested_by, state, created_at, expires_at)
       VALUES ('legacy', 'OLD', 'decision', 'Legacy approval', 'agent', 'pending', 2, 10),
              ('collision', 'OTHER', 'orchestrator.decision', 'Generic approval', 'agent', 'pending', 2, 10)`
    );
    await migrate(t.store, {
      migrations: MIGRATIONS.filter(
        migration => migration.id === '049_decisions'
      ),
    });
    await t.store.run(
      `INSERT INTO approvals (id, ref, kind, summary, requested_by, state, created_at, expires_at, decision_key)
       VALUES ('typed', 'NEW', 'decision', 'Structured choice', 'orchestrator', 'pending', 3, 10, NULL),
              ('land', 'LAND', 'decision', 'Landing choice', 'merge-queue', 'approved', 3, 10, 'land:binding')`
    );
    await t.store.run(
      `INSERT INTO audit (id, at, actor, via, action, target)
       VALUES ('audit-new', 3, 'orchestrator', 'daemon', 'decision.request', 'NEW'),
              ('audit-old', 1, 'orchestrator', 'daemon', 'decision.request', 'OLD')`
    );
    await migrate(t.store);
    const rows = await t.store.all(
      'SELECT id, kind, state, decision_key FROM approvals ORDER BY id'
    );
    assert.deepEqual(
      rows.map(row => ({ ...row })),
      [
        {
          id: 'collision',
          kind: 'decision',
          state: 'pending',
          decision_key: null,
        },
        {
          id: 'land',
          kind: 'orchestrator.decision',
          state: 'approved',
          decision_key: null,
        },
        {
          id: 'legacy',
          kind: 'decision',
          state: 'pending',
          decision_key: null,
        },
        {
          id: 'typed',
          kind: 'orchestrator.decision',
          state: 'pending',
          decision_key: null,
        },
      ]
    );
  });
}
