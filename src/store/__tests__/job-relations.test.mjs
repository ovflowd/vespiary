import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

for (const driver of DRIVERS) {
  it(`imports same-project legacy job links (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const { store } = t;
    await migrate(store, { migrations: MIGRATIONS.slice(0, 43) });
    for (const id of ['root', 'child', 'fix', 'review', 'rerun', 'outside']) {
      const metadata = new Map([
        ['fix', { fixOf: 'root' }],
        ['rerun', { rerunOf: 'root' }],
      ]);
      await store.run(
        `INSERT INTO jobs(id,project_id,title,prompt,kind,parent_id,provider,mode,rank,state,max_attempts,created_by,created_at,updated_at,metadata)
VALUES(?,?,'work','task',?,?,'codex','ro',1,'queued',1,'tester',1,1,?)`,
        [
          id,
          id === 'outside' ? 'other' : 'demo',
          id === 'review' ? 'review' : 'agent',
          ['child', 'review', 'outside'].includes(id) ? 'root' : null,
          JSON.stringify(metadata.get(id) ?? {}),
        ]
      );
    }
    await migrate(store);
    const rows = await store.all(
      'SELECT relation FROM job_relations ORDER BY job_id'
    );
    assert.deepEqual(
      rows.map(r => r.relation),
      ['parent', 'fixOf', 'rerunOf', 'reviewOf']
    );
  });
}
