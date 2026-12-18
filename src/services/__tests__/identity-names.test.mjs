import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { IDENTITY_NAME_TTL_MS } from '../identity-names.mjs';

for (const driver of DRIVERS) {
  describe(`identity names (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('learns names, keeps the one a platform leaves out, and writes only on a change', async () => {
      const { people } = t.services;
      const ana = await people.create({
        name: 'Ana',
        identities: { telegram: ['42'], whatsapp: ['491511234'] },
      });

      const first = await people.learnIdentityName(ana.id, {
        platform: 'telegram',
        id: '42',
        displayName: 'Ana Clara',
        username: 'anaclara',
      });
      assert.equal(first, true);
      const again = await people.learnIdentityName(ana.id, {
        platform: 'telegram',
        id: '42',
        displayName: 'Ana Clara',
        username: null,
      });
      assert.equal(again, false, 'same names, still fresh');

      await people.learnIdentityName(ana.id, {
        platform: 'whatsapp',
        id: '+49 151 1234',
        displayName: 'Ana',
      });
      const nothing = await people.learnIdentityName(ana.id, {
        platform: 'telegram',
        id: '42',
      });
      assert.equal(nothing, false, 'no name, nothing to learn');

      const read = await people.get(ana.id);
      assert.deepEqual(read.identityNames, {
        'telegram:42': {
          displayName: 'Ana Clara',
          username: 'anaclara',
          at: t.clock.now(),
        },
        'whatsapp:491511234': {
          displayName: 'Ana',
          username: null,
          at: t.clock.now(),
        },
      });

      t.clock.advance(IDENTITY_NAME_TTL_MS);
      const stale = await people.learnIdentityName(ana.id, {
        platform: 'telegram',
        id: '42',
        displayName: 'Ana Clara',
      });
      assert.equal(stale, true, 'a day on, it is written again');
    });

    it('drops the name of an unlinked identity', async () => {
      const { people } = t.services;
      const bo = await people.create({
        name: 'Bo',
        identities: { discord: ['7'] },
      });
      await people.learnIdentityName(bo.id, {
        platform: 'discord',
        id: '7',
        username: 'bo',
      });

      const unlinked = await people.unlink(bo.id, 'discord', '7');
      assert.deepEqual(unlinked.identityNames, {});
    });
  });
}
