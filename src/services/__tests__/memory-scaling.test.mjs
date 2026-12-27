import assert from 'node:assert/strict';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { TEST_KEY, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const admin = /** @type {const} */ ({
  actor: 'cli',
  via: 'socket',
  role: 'admin',
});
const pending = { scope: 'shared', title: 'Build', status: 'pending' };

for (const driver of DRIVERS) {
  it(`opens only a page and its merge targets on a warm list (${driver})`, async t => {
    await using fixture = await createTestServices({ driver });
    const { services, store } = fixture;
    const items = Array.from({ length: 160 }, (_, i) => ({
      ...pending,
      body: `Use the local test service for build number ${i}.`,
      tags: ['build'],
    }));
    await memoryCommand(services, admin, { action: 'import', items });
    const all = t.mock.method(store, 'all');
    const q = {
      action: 'list',
      status: 'pending',
      search: 'LOCAL',
      tags: ['build'],
      limit: 5,
      offset: 70,
    };
    const page = await memoryCommand(services, admin, q);
    assert.ok('total' in page);
    assert.equal(page.total, 160);
    assert.equal(page.items.length, 5);
    assert.ok(page.items.every(item => item.repeats));
    const counts = await memoryCommand(services, admin, {
      ...q,
      facets: true,
      limit: 1,
    });
    assert.ok('facets' in counts);
    assert.equal(counts.facets?.counts[0].count, 160);
    const preview = await memoryCommand(services, admin, {
      action: 'preview',
      scope: 'shared',
      files: [{ name: 'test.md', text: items[0].body }],
    });
    assert.ok('duplicates' in preview);
    assert.equal(preview.duplicates, 1);
    let opened = 0;
    for (const call of all.mock.calls) {
      const rows = await call.result;
      opened += rows?.filter(row => row.ciphertext).length ?? 0;
    }
    assert.ok(
      opened <= 11,
      `fetched ${opened} sealed rows for six items and up to five targets`
    );
  });

  it(`refreshes review and search after a reseal without a timestamp change (${driver})`, async () => {
    await using fixture = await createTestServices({ driver });
    const { services, store } = fixture;
    const saved = await memoryCommand(services, admin, {
      action: 'import',
      items: [{ ...pending, body: 'First note' }],
    });
    assert.ok('ids' in saved);
    const [id] = saved.ids;
    const secrets = createSecrets(TEST_KEY);
    for (const title of ['Bearer', 'Changed']) {
      const body = 'Abc12345Def67890';
      const sealed = secrets.seal(
        JSON.stringify({ title, body, tags: ['test'] }),
        `memory:${id}`
      );
      await store.run(
        'UPDATE memories SET nonce=?,ciphertext=?,tag=? WHERE id=?',
        [sealed.nonce, sealed.ciphertext, sealed.tag, id]
      );
      for (const action of ['preview', 'import']) {
        const plan = await memoryCommand(services, admin, {
          action,
          scope: 'shared',
          files: [{ name: 'test.md', text: body }],
        });
        assert.ok('duplicates' in plan);
        assert.equal(plan.duplicates, 1);
      }
      const page = await memoryCommand(services, admin, {
        action: 'list',
        search: title,
        tags: ['test'],
      });
      assert.ok('total' in page);
      assert.equal(page.total, 1);
      assert.equal(page.reviewCount, Number(title === 'Bearer'));
      assert.equal(page.items[0].needsReview, title === 'Bearer');
    }
  });

  it(`checks each batch revision and permission before committing any review (${driver})`, async () => {
    await using fixture = await createTestServices({ driver });
    const { services } = fixture;
    const items = ['One', 'Two', 'Three', 'Four'].map(body => ({
      ...pending,
      body,
    }));
    await memoryCommand(services, admin, { action: 'import', items });
    const page = await memoryCommand(services, admin, { action: 'list' });
    assert.ok('total' in page);
    const reviews = page.items.map(({ id, revision }) => ({ id, revision }));
    for (const action of ['approve', 'reject']) {
      await assert.rejects(
        memoryCommand(services, admin, {
          action,
          reviews: [reviews[0], { ...reviews[1], revision: 'stale' }],
        }),
        /changed/
      );
      await assert.rejects(
        memoryCommand(
          services,
          { ...admin, role: 'observer' },
          { action, reviews }
        ),
        /unavailable/
      );
      await assert.rejects(
        memoryCommand(services, admin, {
          action,
          reviews: [{ id: reviews[0].id }],
        }),
        /Invalid/
      );
      await assert.rejects(
        memoryCommand(services, admin, { action, reviews, id: reviews[0].id }),
        /only approve/
      );
    }
    const left = await memoryCommand(services, admin, {
      action: 'list',
      status: 'pending',
    });
    assert.ok('total' in left);
    assert.equal(left.total, 4);
    await memoryCommand(services, admin, {
      action: 'approve',
      reviews: reviews.slice(0, 2),
    });
    await memoryCommand(services, admin, {
      action: 'reject',
      reviews: reviews.slice(2),
    });
    const final = await memoryCommand(services, admin, { action: 'list' });
    assert.ok('total' in final);
    assert.equal(final.total, 2);
    assert.ok(final.items.every(item => item.status === 'active'));
  });
}

it('renews the SQLite lease during cold memory preview and import', async t => {
  for (const action of ['preview', 'import']) {
    await t.test(action, async sub => {
      await using fixture = await createTestServices({ driver: 'sqlite' });
      const { services, store } = fixture;
      const { leases } = services;
      const { lease } = await leases.acquire('leader', 'local', 20000);
      assert.ok(lease);
      const secrets = createSecrets(TEST_KEY);
      const saved = await memoryCommand(services, admin, {
        action: 'import',
        items: [{ ...pending, body: 'Original' }],
      });
      assert.ok('ids' in saved);
      const [id] = saved.ids;
      /** Force a cold read without changing the note's timestamp.
       * @param {string} body - Replacement text
       * @returns {Promise<void>} Completion
       */
      const reseal = async body => {
        const sealed = secrets.seal(
          JSON.stringify({ title: 'Build', body, tags: [] }),
          `memory:${id}`
        );
        await store.run(
          'UPDATE memories SET nonce=?,ciphertext=?,tag=? WHERE id=?',
          [sealed.nonce, sealed.ciphertext, sealed.tag, id]
        );
      };
      await reseal('Cold');
      const opened = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const all = store.all.bind(store);
      sub.mock.method(
        store,
        'all',
        async (/** @type {Parameters<typeof all>} */ ...args) => {
          const rows = await all(...args);
          if (rows.some(row => row.id === id && row.ciphertext)) {
            // A renewal from this callback would inherit the transaction.
            assert.equal(store.inTx(), false);
            opened.resolve(true);
            await resume.promise;
          }
          return rows;
        }
      );
      const command = memoryCommand(services, admin, {
        action,
        scope: 'shared',
        files: [{ name: 'test.md', text: 'Plain input' }],
      });
      const cold = await Promise.race([opened.promise, command]);
      assert.equal(cold, true);
      try {
        const renewed = await leases.renew(
          'leader',
          'local',
          lease.epoch,
          20000
        );
        assert.ok(renewed);
        await reseal('Plain input');
      } finally {
        resume.resolve(true);
      }
      const result = await command;
      assert.ok('duplicates' in result);
      assert.equal(result.duplicates, 1);
      assert.deepEqual('ids' in result ? result.ids : result.sections, []);
    });
  }
});
