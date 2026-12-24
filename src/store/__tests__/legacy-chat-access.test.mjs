import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';
import { createManualClock } from '#test/clock.mjs';
import { TEST_KEY, TEST_NODE_ID } from '#test/constants.mjs';
import { createTestStore } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

it('hides old owner replies from history and unread counts after a SQLite upgrade and demotion', async () => {
  await using t = await createTestStore('sqlite', { migrate: false });
  const index = MIGRATIONS.findIndex(
    migration => migration.id === '030_audit_publication'
  );
  await migrate(t.store, { migrations: MIGRATIONS.slice(0, index) });
  const clock = createManualClock();
  assert.ok(t.path);
  const services = createServices({
    store: t.store,
    clock,
    events: createEventBus(),
    log: createLogger({ level: 'silent' }),
    paths: createPaths(t.path),
    secrets: createSecrets(TEST_KEY),
    nodeId: TEST_NODE_ID,
  });
  const person = { id: 'pe_owner' };
  for (const [id, name] of [
    [person.id, 'Owner'],
    ['pe_other', 'Other owner'],
  ]) {
    await t.store.run(
      `INSERT INTO people (id, name, roles, identities, prefer_dm, created_at)
       VALUES (?, ?, '["owner"]', '{}', 0, ?)`,
      [id, name, clock.now()]
    );
  }
  for (const text of [
    'Private People roster',
    '**Private branch cookie: [redacted]**',
  ]) {
    await t.store.run(
      `INSERT INTO web_chat_messages (person_id,direction,kind,text,parts,created_at)
       VALUES (?,'out','text',?,'[]',?)`,
      [person.id, text, clock.now()]
    );
  }
  await migrate(t.store);
  const repeated = await migrate(t.store);
  assert.deepEqual(repeated, []);
  const before = await services.webChat.readState(person.id, 'conversation');
  assert.equal(before.unread, 2);
  await services.people.update(person.id, { roles: ['member'] });
  const after = await services.webChat.readState(person.id, 'conversation');
  assert.equal(after.unread, 0);
  const history = await services.webChat.list(person.id);
  assert.deepEqual(history, []);
});
