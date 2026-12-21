import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

for (const driver of DRIVERS) {
  it(`keeps setup closed on an existing instance (${driver})`, async t => {
    const db = await createTestStore(driver, { migrate: false });
    t.after(() => db.cleanup());
    await migrate(db.store, {
      migrations: MIGRATIONS.filter(m => m.id < '065_setup_wizard'),
    });
    await db.store.run('INSERT INTO setup_state (id,completed) VALUES (1,1)');
    await migrate(db.store);
    const row = await db.store.get('SELECT * FROM setup_state WHERE id=1');
    assert.equal(row?.wizard_completed_by, 'upgrade');
    assert.ok(Number(row?.wizard_completed_at) > 0);
  });
}
