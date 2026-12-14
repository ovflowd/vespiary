import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`people service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('concurrent identity changes to one person all survive', async () => {
      const bo = await t.services.people.create({ name: 'Bo' });
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          t.services.people.link(bo.id, 'telegram', `t${index}`)
        )
      );
      const person = await t.services.people.get(bo.id);
      assert.equal(person.identities.telegram?.length, 10);
    });
  });
}

describe('people service', () => {
  /** @type {Awaited<ReturnType<typeof createTestServices>>} */
  let t;
  beforeEach(async () => {
    t = await createTestServices();
  });
  afterEach(() => t.cleanup());

  it('creates people with roles and unique identities', async () => {
    const alice = await t.services.people.create({
      name: 'Alice',
      roles: ['owner'],
      identities: { whatsapp: ['+351', '+351'] },
    });
    assert.deepEqual(alice.identities, { whatsapp: ['+351'] });
    await assert.rejects(t.services.people.create({ name: 'Alice' }), {
      code: 'E_CONFLICT',
    });
    await assert.rejects(
      t.services.people.create({
        name: 'Bob',
        identities: { whatsapp: ['+351'] },
      }),
      {
        code: 'E_CONFLICT',
      }
    );
    await assert.rejects(
      t.services.people.create({
        name: 'Eve',
        roles: [/** @type {any} */ ('root')],
      }),
      {
        code: 'E_INVALID',
      }
    );
    const bob = await t.services.people.create({ name: 'Bob' });
    assert.deepEqual(bob.roles, ['member']);
    const found = await t.services.people.findByIdentity('whatsapp', '+351');
    assert.equal(found?.id, alice.id);
    const approvers = await t.services.people.withRoles(['owner', 'approver']);
    assert.deepEqual(
      approvers.map(person => person.name),
      ['Alice']
    );
    const renamed = await t.services.people.update('Bob', {
      name: 'Robert',
      preferDm: true,
    });
    assert.equal(renamed.preferDm, true);
    await t.services.people.remove('Robert');
    const people = await t.services.people.list();
    assert.equal(people.length, 1);
  });

  it('links identities with one-time codes', async () => {
    const alice = await t.services.people.create({ name: 'Alice' });
    const { code, expiresAt } = await t.services.people.createLinkCode(
      alice.id
    );
    assert.match(code, /^[A-Z2-9]{8}$/);
    assert.equal(expiresAt, t.clock.now() + 15 * 60_000);
    const linked = await t.services.people.redeemLinkCode(
      code.toLowerCase(),
      'telegram',
      '42'
    );
    assert.deepEqual(linked?.identities, { telegram: ['42'] });
    const reused = await t.services.people.redeemLinkCode(
      code,
      'telegram',
      '43'
    );
    assert.equal(reused, null);
    const expiring = await t.services.people.createLinkCode(alice.id, {
      ttlMs: 1000,
    });
    t.clock.advance(1001);
    const expired = await t.services.people.redeemLinkCode(
      expiring.code,
      'slack',
      'U1'
    );
    assert.equal(expired, null);
    const unlinked = await t.services.people.unlink(alice.id, 'telegram', '42');
    assert.deepEqual(unlinked.identities, {});
  });
});
