import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { providersSchema } from '#config/sections/agents.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

import { migrate } from '../migrate.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';

const THROUGH = MIGRATIONS.filter(({ id }) => id <= '080_perplexity_opt_in');
const BEFORE = MIGRATIONS.filter(({ id }) => id < '080');

for (const driver of DRIVERS) {
  describe(`Perplexity opt-in upgrade (${driver})`, () => {
    for (const version of [31, 72, BEFORE.length]) {
      it(`appends Perplexity after the release migrations from ${version}`, async () => {
        await using fixture = await createTestStore(driver, { migrate: false });
        await migrate(fixture.store, { migrations: BEFORE.slice(0, version) });
        const applied = await migrate(fixture.store, {
          migrations: THROUGH,
        });
        assert.deepEqual(applied, [
          ...BEFORE.slice(version).map(m => m.id),
          '080_perplexity_opt_in',
        ]);
        assert.equal(applied.at(-1), '080_perplexity_opt_in');
      });
    }
    it('keeps an existing Perplexity account usable without a providers row', async () => {
      await using fixture = await createTestStore(driver, { migrate: false });
      await migrate(fixture.store, { migrations: BEFORE });
      await fixture.store.run(
        `INSERT INTO accounts (id, provider, label, auth_kind, created_at)
         VALUES ('acc_pplx', 'perplexity', 'research', 'api_key', 1)`
      );
      await migrate(fixture.store, { migrations: THROUGH });
      const row = await fixture.store.get(
        "SELECT value FROM settings WHERE key = 'providers'"
      );
      assert.ok(row);
      const { perplexity } = providersSchema.parse(
        typeof row.value === 'string' ? JSON.parse(row.value) : row.value
      );
      assert.equal(perplexity.enabled, true);
    });

    for (const used of [false, true]) {
      it(`${used ? 'keeps' : 'turns off'} what 0.3.0-rc.5 stored as the default`, async () => {
        await using fixture = await createTestStore(driver, { migrate: false });
        await migrate(fixture.store, { migrations: BEFORE });
        // Any change to a provider stored the whole section.
        const { perplexity, ...others } = providersSchema.parse({
          claude: { preferredModels: ['sonnet'] },
        });
        await fixture.store.run(
          "INSERT INTO settings (key, value, version, updated_at) VALUES ('providers', ?, 1, 1), ('swarm', ?, 1, 1)",
          [
            JSON.stringify({
              ...others,
              perplexity: { ...perplexity, enabled: true },
            }),
            JSON.stringify({ provider: used ? 'perplexity' : 'claude' }),
          ]
        );
        await migrate(fixture.store, { migrations: THROUGH });
        const row = await fixture.store.get(
          "SELECT value FROM settings WHERE key = 'providers'"
        );
        assert.ok(row);
        assert.deepEqual(
          typeof row.value === 'string' ? JSON.parse(row.value) : row.value,
          { ...others, perplexity: { ...perplexity, enabled: used } }
        );
      });
    }

    it('keeps model-qualified fallback providers enabled', async () => {
      await using fixture = await createTestStore(driver, { migrate: false });
      await migrate(fixture.store, { migrations: BEFORE });
      await fixture.store.run(
        "INSERT INTO settings (key, value, version, updated_at) VALUES ('swarm', ?, 1, 1)",
        [
          JSON.stringify({
            fallbacks: ['perplexity:anthropic/claude-sonnet-5'],
          }),
        ]
      );
      await migrate(fixture.store, { migrations: THROUGH });
      const row = await fixture.store.get(
        "SELECT value FROM settings WHERE key = 'providers'"
      );
      assert.ok(row);
      const providers = providersSchema.parse(
        typeof row.value === 'string' ? JSON.parse(row.value) : row.value
      );
      assert.equal(providers.perplexity.enabled, true);
    });

    for (const [use, overrides] of Object.entries({
      reviewer: { review: { reviewer: { provider: 'perplexity' } } },
      'conflict repair': { mergeQueue: { repairModels: ['perplexity'] } },
      // Projects from before 0.3.0 keep their merge queue settings here.
      'conflict repair under its old name': {
        land: { repairModels: ['perplexity'] },
      },
    })) {
      it(`keeps a project's ${use} enabled without a global role`, async () => {
        await using fixture = await createTestStore(driver, { migrate: false });
        await migrate(fixture.store, { migrations: BEFORE });
        await fixture.store.run(
          `INSERT INTO projects (id, name, source_kind, source, provider_overrides, created_at)
         VALUES ('p_web', 'web', 'path', '/srv/web', ?, 1)`,
          [JSON.stringify(overrides)]
        );
        await migrate(fixture.store, { migrations: THROUGH });
        const row = await fixture.store.get(
          "SELECT value FROM settings WHERE key = 'providers'"
        );
        assert.ok(row);
        const providers =
          typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
        assert.equal(providers.perplexity.enabled, true);
      });
    }

    it('preserves an explicit disable even when a role references Perplexity', async () => {
      await using fixture = await createTestStore(driver, { migrate: false });
      await migrate(fixture.store, { migrations: BEFORE });
      await fixture.store.run(
        "INSERT INTO settings (key, value, version, updated_at) VALUES ('providers', ?, 1, 1), ('swarm', ?, 1, 1)",
        [
          JSON.stringify({ perplexity: { enabled: false } }),
          JSON.stringify({ provider: 'perplexity' }),
        ]
      );
      await migrate(fixture.store, { migrations: THROUGH });
      const row = await fixture.store.get(
        "SELECT value, version FROM settings WHERE key = 'providers'"
      );
      assert.equal(row?.version, 1);
    });
  });
}
