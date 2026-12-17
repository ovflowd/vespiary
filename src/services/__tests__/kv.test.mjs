import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`kv service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('stores plain and sealed JSON', async () => {
      await t.services.kv.set('wa', 'creds', { me: 'x' }, { encrypt: true });
      await t.services.kv.set('wa', 'plain', [1, 2]);
      const row = await t.store.get(
        'SELECT value FROM kv WHERE namespace = ? AND key = ?',
        ['wa', 'creds']
      );
      assert.match(String(row?.value), /^sealed:v1\./);
      const creds = await t.services.kv.get('wa', 'creds');
      assert.deepEqual(creds, { me: 'x' });
      const plain = await t.services.kv.get('wa', 'plain');
      assert.deepEqual(plain, [1, 2]);
      await t.services.kv.set('wa', 'plain', 'replaced');
      const keys = await t.services.kv.keys('wa');
      assert.deepEqual(keys, ['creds', 'plain']);
      const deleted = await t.services.kv.delete('wa', 'creds');
      assert.equal(deleted, true);
      const missing = await t.services.kv.get('wa', 'creds');
      assert.equal(missing, undefined);
      const cleared = await t.services.kv.clear('wa');
      assert.equal(cleared, 1);
    });

    it('writes only over the value the caller read', async () => {
      const { kv } = t.services;
      const added = await kv.compareAndSet('cas', 'k', undefined, { n: 1 });
      assert.equal(added, true);
      const twice = await kv.compareAndSet('cas', 'k', undefined, { n: 9 });
      assert.equal(twice, false, 'adds only a missing key');
      const read = await kv.get('cas', 'k');
      const moved = await kv.compareAndSet('cas', 'k', read, { n: 2 });
      assert.equal(moved, true);
      const stale = await kv.compareAndSet('cas', 'k', read, { n: 3 });
      assert.equal(stale, false, 'refuses a write over a newer value');
      const current = await kv.get('cas', 'k');
      assert.deepEqual(current, { n: 2 });
      const staleDelete = await kv.compareAndSet('cas', 'k', read, undefined);
      assert.equal(staleDelete, false);
      const deleted = await kv.compareAndSet('cas', 'k', current, undefined);
      assert.equal(deleted, true);
      const gone = await kv.compareAndSet('cas', 'k', current, { n: 4 });
      assert.equal(gone, false, 'never brings a deleted key back');
      const missing = await kv.get('cas', 'k');
      assert.equal(missing, undefined);
    });

    it('prunes the entries of a namespace not written since a time', async () => {
      await t.services.kv.set('map', 'old', 1);
      await t.services.kv.set('other', 'old', 1);
      t.clock.advance(1000);
      const cutoff = t.clock.now();
      await t.services.kv.set('map', 'new', 2);
      const pruned = await t.services.kv.prune('map', cutoff);
      assert.equal(pruned, 1);
      const left = await t.services.kv.keys('map');
      assert.deepEqual(left, ['new']);
      const untouched = await t.services.kv.keys('other');
      assert.deepEqual(untouched, ['old']);
    });
  });
}
