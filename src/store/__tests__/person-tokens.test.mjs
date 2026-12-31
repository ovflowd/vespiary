import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

const ID = '086_person_tokens';

for (const driver of DRIVERS) {
  it(`leaves approvals from before the update to whoever asked for them (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    await migrate(t.store, {
      migrations: MIGRATIONS.filter(({ id }) => id < ID),
    });

    for (const [id, role, scope] of [
      ['t_main', 'orchestrator', 'orchestrator'],
      ['t_desk', 'operator', 'oauth:oc_desk'],
      ['t_job', 'agent', 'job:j_1'],
      ['t_laptop', 'operator', null],
    ]) {
      await t.store.run(
        "INSERT INTO api_tokens (id, label, role, scope, token_hash, created_at) VALUES (?, 'x', ?, ?, 'h', 1)",
        [id, role, scope]
      );
    }

    const asked = /** @type {const} */ ([
      // These two get another token, and go on under their scope.
      ['t_main', 'orchestrator'],
      ['t_desk', 'oauth:oc_desk'],
      ['t_job', 't_job'],
      ['t_laptop', 't_laptop'],
      ['t_gone', 't_gone'],
      ['pe_1', 'pe_1'],
      ['cli', 'cli'],
    ]);

    for (const [asker] of asked) {
      await t.store.run(
        "INSERT INTO approvals (id, ref, kind, summary, requested_by, requester_id, state, created_at, expires_at) VALUES (?, ?, 'queue_clear', 's', 'x', ?, 'approved', 1, 2)",
        [`ap_${asker}`, asker, asker]
      );
    }

    const applied = await migrate(t.store, {
      migrations: MIGRATIONS.filter(({ id }) => id <= ID),
    });
    assert.deepEqual(applied, [ID]);
    const rows = await t.store.all('SELECT ref, requester_id FROM approvals');
    assert.deepEqual(
      Object.fromEntries(rows.map(row => [row.ref, row.requester_id])),
      Object.fromEntries(asked)
    );
  });
}
