import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { SESSION_MAX_AGE_MS } from '../constants.mjs';

for (const driver of DRIVERS) {
  describe(`web sessions service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('hashed sessions with sliding expiry, setup code, invites and credentials', async () => {
      const credential = await t.services.webSessions.addCredential({
        id: 'cred-1',
        userLabel: 'laptop',
        publicKey: new Uint8Array([1, 2, 3]),
        transports: ['internal'],
      });
      assert.deepEqual([...credential.publicKey], [1, 2, 3]);
      const { sessionId, expiresAt } = await t.services.webSessions.create({
        credentialId: 'cred-1',
        ttlMs: 10 * 60_000,
      });
      const stored = await t.store.get('SELECT id_hash FROM web_sessions');
      assert.notEqual(stored?.id_hash, sessionId);
      assert.equal(expiresAt, t.clock.now() + 10 * 60_000);

      t.clock.advance(5 * 60_000);
      const session = await t.services.webSessions.verify(sessionId, {
        ttlMs: 10 * 60_000,
      });
      assert.equal(session?.userLabel, 'laptop');
      assert.equal(session?.expiresAt, t.clock.now() + 10 * 60_000);
      t.clock.advance(9 * 60_000);
      const slid = await t.services.webSessions.verify(sessionId, {
        ttlMs: 10 * 60_000,
      });
      assert.ok(slid);
      t.clock.advance(11 * 60_000);
      const expired = await t.services.webSessions.verify(sessionId, {
        ttlMs: 10 * 60_000,
      });
      assert.equal(expired, null);

      const other = await t.services.webSessions.create({
        credentialId: 'cred-1',
        ttlMs: 60_000,
      });
      const sessions = await t.services.webSessions.list();
      assert.equal(sessions.length, 1);
      await t.services.webSessions.removeCredential('cred-1');
      const gone = await t.services.webSessions.verify(other.sessionId, {
        ttlMs: 60_000,
      });
      assert.equal(gone, null);

      const initial = await t.services.webSessions.setupState();
      assert.deepEqual(initial, {
        completed: false,
        codeActive: false,
        codeExpiresAt: null,
      });
      const setup = await t.services.webSessions.createSetupCode();
      assert.match(String(setup?.code), /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const wrong = await t.services.webSessions.verifySetupCode('AAAA-AAAA');
      assert.equal(wrong, false);
      const right = await t.services.webSessions.verifySetupCode(
        String(setup?.code).toLowerCase().replace('-', '')
      );
      assert.equal(right, true);
      await t.services.webSessions.completeSetup();
      const done = await t.services.webSessions.verifySetupCode(
        String(setup?.code)
      );
      assert.equal(done, false);
      const noMore = await t.services.webSessions.createSetupCode();
      assert.equal(noMore, null);

      const invite = await t.services.webSessions.createInvite({
        label: 'phone',
        ttlMs: 1000,
      });
      const checked = await t.services.webSessions.checkInvite(invite.code);
      assert.equal(checked?.label, 'phone');
      const consumed = await t.services.webSessions.consumeInvite(invite.code);
      assert.deepEqual(consumed, { label: 'phone' });
      const twice = await t.services.webSessions.consumeInvite(invite.code);
      assert.equal(twice, null);
    });

    it('a session in constant use still ends at its maximum age', async () => {
      const day = 86_400_000;
      const { sessionId } = await t.services.webSessions.create({
        credentialId: null,
        ttlMs: 7 * day,
      });
      for (let elapsed = 0; elapsed < 29; elapsed++) {
        t.clock.advance(day);
        const alive = await t.services.webSessions.verify(sessionId, {
          ttlMs: 7 * day,
        });
        assert.ok(alive, `day ${elapsed + 1}`);
        assert.ok(alive.expiresAt <= alive.createdAt + SESSION_MAX_AGE_MS);
      }
      t.clock.advance(day);
      const ended = await t.services.webSessions.verify(sessionId, {
        ttlMs: 7 * day,
      });
      assert.equal(ended, null);
    });

    it('one-time invites and link codes work once even when redeemed concurrently', async () => {
      const alice = await t.services.people.create({ name: 'Alice' });
      for (let round = 0; round < 10; round++) {
        const invite = await t.services.webSessions.createInvite({
          label: `phone-${round}`,
        });
        const consumed = await Promise.all([
          t.services.webSessions.consumeInvite(invite.code),
          t.services.webSessions.consumeInvite(invite.code),
        ]);
        assert.equal(consumed.filter(Boolean).length, 1);
        const { code } = await t.services.people.createLinkCode(alice.id);
        const linked = await Promise.all([
          t.services.people.redeemLinkCode(code, 'telegram', `a${round}`),
          t.services.people.redeemLinkCode(code, 'telegram', `b${round}`),
        ]);
        assert.equal(linked.filter(Boolean).length, 1);
      }
      const person = await t.services.people.get(alice.id);
      assert.equal(person.identities.telegram?.length, 10);
    });
  });
}
