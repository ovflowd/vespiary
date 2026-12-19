import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

for (const driver of DRIVERS) {
  it(`marks historical progress read without advancing past conversations (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    const index = MIGRATIONS.findIndex(
      m => m.id === '032_notification_activity'
    );
    await migrate(t.store, { migrations: MIGRATIONS.slice(0, index) });
    await t.store.run(
      "INSERT INTO people (id,name,roles,identities,created_at) VALUES ('p','Pat','[]','{}',1)"
    );
    for (const [kind, text, request] of [
      ['notice', '📊 **Progress**\nDone', null],
      ['progress', 'Working', null],
      ['notice', '⚠️ **Alert: orchestrator.stale**', null],
      ['progress', 'A reply', 'r'],
      ['text', 'A conversation', null],
      [
        'notice',
        '⚠️ **Alert: security**\nDo not treat **Progress** as a heading here.',
        null,
      ],
    ]) {
      await t.store.run(
        `INSERT INTO web_chat_messages (person_id,direction,kind,text,parts,request_id,created_at)
         VALUES ('p','out',?,?,'[]',?,1)`,
        [kind, text, request]
      );
    }
    await migrate(t.store);
    const rows = await t.store.all(
      'SELECT notification_kind,notification_read FROM web_chat_messages ORDER BY id'
    );
    assert.deepEqual(
      rows.map(row => [row.notification_kind, row.notification_read]),
      [
        ['activity', 1],
        ['activity', 1],
        ['activity', 1],
        [null, 0],
        [null, 0],
        [null, 0],
      ]
    );
    const reads = await t.store.all('SELECT * FROM web_chat_reads');
    assert.deepEqual(reads, []);
  });
}
