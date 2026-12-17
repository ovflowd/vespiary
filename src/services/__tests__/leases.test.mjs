import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`leases service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('acquire, renew, contend, take over after expiry with a new epoch', async () => {
      const first = await t.services.leases.acquire('leader', 'n1', 20_000);
      assert.deepEqual(first, {
        acquired: true,
        lease: {
          name: 'leader',
          holder: 'n1',
          epoch: 1,
          expiresAt: t.clock.now() + 20_000,
        },
      });
      const contended = await t.services.leases.acquire('leader', 'n2', 20_000);
      assert.equal(contended.acquired, false);
      assert.equal(contended.lease?.holder, 'n1');
      t.clock.advance(5000);
      const renewed = await t.services.leases.renew('leader', 'n1', 1, 20_000);
      assert.equal(renewed, true);
      t.clock.advance(20_001);
      const lost = await t.services.leases.renew('leader', 'n1', 1, 20_000);
      assert.equal(lost, false);
      const takeover = await t.services.leases.acquire('leader', 'n2', 20_000);
      assert.equal(takeover.acquired, true);
      assert.equal(takeover.lease?.epoch, 2);
      const stale = await t.services.leases.renew('leader', 'n1', 1, 20_000);
      assert.equal(stale, false);
      const released = await t.services.leases.release('leader', 'n2', 2);
      assert.equal(released, true);
      const again = await t.services.leases.acquire('leader', 'n1', 20_000);
      assert.equal(again.lease?.epoch, 3);
    });

    it('lists leases by prefix, expired ones too, and forgets one', async () => {
      await t.services.leases.acquire('claim:request:a', 'main', 1000);
      await t.services.leases.acquire('claim:request:b', 'second', 50_000);
      await t.services.leases.acquire('claim:job:c', 'main', 1000);
      await t.services.leases.acquire('claim_request:d', 'main', 1000);
      await t.services.leases.acquire('CLAIM:request:e', 'main', 1000);
      await t.services.leases.acquire('claimXrequest:f', 'main', 1000);
      t.clock.advance(2000);
      const wildcard = await t.services.leases.list('claim_');
      assert.deepEqual(
        wildcard.map(lease => lease.name),
        ['claim_request:d'],
        '_ in the prefix is a character, not a wildcard'
      );
      const listed = await t.services.leases.list('claim:request:');
      assert.deepEqual(
        listed.map(lease => [lease.name, lease.holder]),
        [
          ['claim:request:a', 'main'],
          ['claim:request:b', 'second'],
        ]
      );
      await t.services.leases.forget('claim:request:a');
      const left = await t.services.leases.list('claim:request:');
      assert.deepEqual(
        left.map(lease => lease.name),
        ['claim:request:b']
      );
    });
  });
}
