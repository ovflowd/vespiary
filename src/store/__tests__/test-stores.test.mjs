import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { MIGRATIONS } from '../migrations/index.mjs';

/** @import { Store } from '../types.d.ts' */

/**
 * What a test could notice of an earlier one.
 *
 * @param {Store} store - A test store
 * @returns {Promise<Record<string, any>>} Its rows, and the id the next event gets
 */
const look = async store => {
  const settings = await store.all('SELECT key, value FROM settings');
  const audit = await store.all('SELECT published FROM audit_counter');
  const kv = await store.all('SELECT key FROM kv');
  const migrations = await store.all('SELECT id FROM schema_migrations');
  const event = await store.get(
    "INSERT INTO events (type, at, node_id) VALUES ('test', 0, 'node') RETURNING id"
  );
  return { settings, audit, kv, migrations: migrations.length, event };
};

/**
 * Changes rows of every kind: seeded ones, new ones and a deleted migration.
 *
 * @param {Store} store - A test store
 */
const write = async store => {
  await store.run("UPDATE settings SET value = '{}'");
  await store.run('UPDATE audit_counter SET published = 7');
  await store.run('DELETE FROM schema_migrations');
  await store.run(
    "INSERT INTO kv (namespace, key, value, updated_at) VALUES ('test', 'a', '1', 0)"
  );
};

for (const driver of DRIVERS) {
  it(`starts every store as the migrations left it (${driver})`, async () => {
    const first = await createTestStore(driver);
    const fresh = await look(first.store);
    await write(first.store);
    await first.cleanup();

    await using second = await createTestStore(driver);
    const again = await look(second.store);

    assert.deepEqual(again, fresh);
    assert.equal(again.migrations, MIGRATIONS.length);
  });

  it(`starts numbering again after a row that was refused (${driver})`, async () => {
    const first = await createTestStore(driver);
    await assert.rejects(
      first.store.run('INSERT INTO events (type, at) VALUES (NULL, 0)')
    );
    await first.cleanup();

    await using second = await createTestStore(driver);
    const { event } = await look(second.store);

    assert.equal(Number(event?.id), 1);
  });

  it(`gives no store the tables that an earlier test changed (${driver})`, async () => {
    const first = await createTestStore(driver);
    await first.store.exec('ALTER TABLE kv ADD COLUMN extra TEXT');
    await first.cleanup();

    await using second = await createTestStore(driver);

    await assert.rejects(second.store.all('SELECT extra FROM kv'), /extra/);
  });

  it(`keeps stores that are open together apart (${driver})`, async () => {
    await using one = await createTestStore(driver);
    await using two = await createTestStore(driver);
    await write(one.store);

    const rows = await two.store.all('SELECT key FROM kv');

    assert.deepEqual(rows, []);
  });
}
