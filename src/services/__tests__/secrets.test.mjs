import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe('secrets service', () => {
  it('stores ciphertext and only ever returns metadata with a fingerprint', async () => {
    const created = await t.services.secrets.create({
      kind: 'test',
      label: 'one',
      value: 'p@ssw0rd',
    });
    assert.deepEqual(Object.keys(created).toSorted(), [
      'createdAt',
      'fingerprint',
      'id',
      'kind',
      'label',
      'ref',
      'set',
      'updatedAt',
    ]);
    assert.equal(created.set, true);
    assert.match(created.fingerprint, /^[0-9a-f]{8}$/);
    const listed = await t.services.secrets.list();
    const fetched = await t.services.secrets.get(created.id);
    assert.equal(JSON.stringify([listed, fetched]).includes('p@ssw0rd'), false);
    const row = await t.store.get('SELECT * FROM secrets WHERE id = ?', [
      created.id,
    ]);
    assert.equal(
      Buffer.from(row?.ciphertext).toString().includes('p@ssw0rd'),
      false
    );
    const revealed = await t.services.secrets.reveal(created.id);
    assert.equal(revealed, 'p@ssw0rd');
  });

  it('rotates in place and resolves refs', async () => {
    const created = await t.services.secrets.create({ value: 'a' });
    const rotated = await t.services.secrets.update(created.id, 'b');
    assert.equal(rotated.ref, created.ref);
    assert.notEqual(rotated.fingerprint, created.fingerprint);
    const value = await t.services.secrets.resolve(created.ref);
    assert.equal(value, 'b');
    const none = await t.services.secrets.resolve(null);
    assert.equal(none, null);
    await assert.rejects(t.services.secrets.resolve('plain'), {
      code: 'E_INVALID',
    });
    const ref = await t.services.secrets.toRef(created.ref);
    assert.equal(ref, created.ref);
    await t.services.secrets.remove(created.id);
    await assert.rejects(t.services.secrets.get(created.id), {
      code: 'E_NOT_FOUND',
    });
  });

  it('refuses a ciphertext moved to another row', async () => {
    const a = await t.services.secrets.create({ value: 'alpha' });
    const b = await t.services.secrets.create({ value: 'beta' });
    const rowA = await t.store.get('SELECT * FROM secrets WHERE id = ?', [
      a.id,
    ]);
    await t.store.run(
      'UPDATE secrets SET nonce = ?, ciphertext = ?, tag = ? WHERE id = ?',
      [rowA?.nonce, rowA?.ciphertext, rowA?.tag, b.id]
    );
    await assert.rejects(t.services.secrets.reveal(b.id), {
      code: 'E_INTERNAL',
    });
  });
});
