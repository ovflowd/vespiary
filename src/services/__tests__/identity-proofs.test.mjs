import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as migration from '#store/migrations/113_identity_proofs.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @typedef {Awaited<ReturnType<typeof createTestServices>>} TestServices */

const PHONE = '4915112345678';
const KEY = `whatsapp:${PHONE}`;

/** @param {TestServices} t - Services
 * @param {string} name - A new person
 * @param {string[]} [numbers] - Numbers typed in for them
 * @returns {Promise<string>} Their id */
const person = async (t, name, numbers = []) => {
  const { id } = await t.services.people.create({
    name,
    identities: numbers.length ? { whatsapp: numbers } : {},
  });

  return id;
};

/** @param {TestServices} t - Services
 * @param {string} id - A person
 * @returns {Promise<string[]>} Their proven identities */
const provenOf = async (t, id) => {
  const found = await t.services.people.get(id);

  return found.provenIdentities;
};

/** @param {TestServices} t - Services
 * @param {string} action - The audited action
 * @param {string} target - The person
 * @param {{ via?: string, by?: string, data?: object }} [entry] - How and what
 * @returns {Promise<void>}
 */
const logged = async (t, action, target, entry = {}) => {
  await t.services.audit.record({
    actor: 'someone',
    actorPersonId: entry.by,
    via: entry.via ?? 'web',
    action,
    target,
    data: entry.data ?? {},
  });
  t.clock.advance(1000);
};

/**
 * @param {TestServices} t - Services
 * @param {string} id - Who sent a code from their number, as a release before
 * proofs recorded it
 * @returns {Promise<void>}
 */
const redeemed = (t, id) =>
  logged(t, 'person.link', id, {
    via: 'whatsapp',
    by: id,
    data: { channelId: 'wa', platformId: PHONE },
  });

/** @param {TestServices} t - Services
 * @returns {Promise<void>} The upgrade's look at everyone, again */
const upgrade = async t => {
  await t.store.run("UPDATE people SET identity_proofs = '{}'");
  await t.store.tx(db => migration.backfill(db, { now: t.clock.now() }));
};

/** @param {TestServices} t - Services
 * @param {string} id - A person holding the number
 * @param {(id: string) => Promise<void>} history - What the log says of it
 * @returns {Promise<string[]>} What the upgrade finds proven */
const afterUpgrade = async (t, id, history) => {
  // The one before may have removed it.
  await t.store.run('UPDATE people SET identities = ? WHERE id = ?', [
    JSON.stringify({ whatsapp: [PHONE] }),
    id,
  ]);
  await history(id);
  await upgrade(t);

  return provenOf(t, id);
};

for (const driver of DRIVERS) {
  describe(`Proof of a chat identity (${driver})`, () => {
    it('comes from a link code, not from typing', async () => {
      await using t = await createTestServices({ driver });
      const id = await person(t, 'Ada', [PHONE]);
      const found1 = await provenOf(t, id);
      assert.deepEqual(found1, []);

      const { code } = await t.services.people.createLinkCode(id);
      const linked = await t.services.people.redeemLinkCode(
        code,
        'whatsapp',
        PHONE
      );

      assert.deepEqual(linked?.provenIdentities, [KEY]);
      const found2 = await provenOf(t, id);
      assert.deepEqual(found2, [KEY]);
    });

    it('is gone once the identity is removed and typed back', async () => {
      await using t = await createTestServices({ driver });
      const id = await person(t, 'Ada');
      const { code } = await t.services.people.createLinkCode(id);
      await t.services.people.redeemLinkCode(code, 'whatsapp', PHONE);

      await t.services.people.unlink(id, 'whatsapp', PHONE);
      await t.services.people.link(id, 'whatsapp', PHONE);
      const found3 = await provenOf(t, id);
      assert.deepEqual(found3, []);

      const next = await t.services.people.createLinkCode(id);
      await t.services.people.redeemLinkCode(next.code, 'whatsapp', PHONE);
      await t.services.people.update(id, { identities: {} });
      await t.services.people.update(id, {
        identities: { whatsapp: [PHONE] },
      });
      const found4 = await provenOf(t, id);
      assert.deepEqual(found4, []);
    });
  });

  describe(`Identities from before proofs (${driver})`, () => {
    it('are kept when proven by a code the person or the server made', async () => {
      await using t = await createTestServices({ driver });
      const own = await person(t, 'Ada', [PHONE]);

      const signedIn = await afterUpgrade(t, own, async id => {
        await logged(t, 'person.link-code', id, { by: id });
        await redeemed(t, id);
      });
      assert.deepEqual(signedIn, [KEY]);

      await t.store.run('DELETE FROM audit');
      const onServer = await afterUpgrade(t, own, async id => {
        await logged(t, 'person.link-code', id, { via: 'socket' });
        await redeemed(t, id);
      });
      assert.deepEqual(onServer, [KEY]);
    });

    it('are not proven when typed, or when the log cannot tell', async () => {
      await using t = await createTestServices({ driver });
      const id = await person(t, 'Ada', [PHONE]);
      const owner = await person(t, 'Olga');

      const typed = await afterUpgrade(t, id, () =>
        logged(t, 'person.link', id, {
          by: owner,
          data: { platform: 'whatsapp', id: PHONE },
        })
      );
      assert.deepEqual(typed, []);

      const noCode = await afterUpgrade(t, id, () => redeemed(t, id));
      assert.deepEqual(noCode, []);

      const anothers = await afterUpgrade(t, id, async () => {
        await logged(t, 'person.link-code', id, { by: owner });
        await redeemed(t, id);
      });
      assert.deepEqual(anothers, []);
    });

    it('are not proven when removed since the code', async () => {
      await using t = await createTestServices({ driver });
      const id = await person(t, 'Ada', [PHONE]);
      const proved = async () => {
        await t.store.run('DELETE FROM audit');
        await logged(t, 'person.link-code', id, { by: id });
        await redeemed(t, id);
      };

      const unlinked = await afterUpgrade(t, id, async () => {
        await proved();
        await logged(t, 'person.unlink', id, {
          data: { platform: 'whatsapp', id: PHONE },
        });
      });
      assert.deepEqual(unlinked, []);

      const replaced = await afterUpgrade(t, id, async () => {
        await proved();
        await logged(t, 'person.update', id, { data: { identities: {} } });
      });
      assert.deepEqual(replaced, []);

      const renamed = await afterUpgrade(t, id, async () => {
        await proved();
        await logged(t, 'person.update', id, { data: { name: 'Ada' } });
      });
      assert.deepEqual(renamed, [KEY]);
    });

    it('are news to nobody', async () => {
      await using t = await createTestServices({ driver });
      await person(t, 'Ada', [PHONE]);

      await upgrade(t);

      const found5 = await t.services.people.untoldChatAccounts();
      assert.deepEqual(found5, []);
    });
  });
}
