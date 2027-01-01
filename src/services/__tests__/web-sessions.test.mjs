import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { DEFAULT_CONFIRM_MINUTES } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { forUpdate } from '#store/sql.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { SESSION_MAX_AGE_MS } from '../constants.mjs';

/**
 * Two browsers registering the first passkey with the same setup code at
 * once. A few pooled connections open first: from a cold pool, the second
 * connection only opens once the first transaction has committed, and the
 * race never happens.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {[any, any]} owners - Who each says the owner is
 * @returns {Promise<string[]>} How each ended, `in` or an error code, sorted
 */
const raceFirstPasskeys = async (t, owners) => {
  await Promise.all(
    [1, 2, 3].map(() =>
      t.store.tx(async () => {
        await t.store.get('SELECT 1 AS one');
        await sleep(30);
      })
    )
  );
  await t.services.webSessions.createSetupCode();
  const results = await Promise.allSettled(
    owners.map((person, index) =>
      t.services.webSessions.addFirstPasskey({
        credential: {
          id: `key-${index}`,
          userLabel: `key ${index}`,
          publicKey: new Uint8Array([1]),
        },
        person,
      })
    )
  );

  return results
    .map(result => (result.status === 'fulfilled' ? 'in' : result.reason.code))
    .toSorted();
};

/** @typedef {Awaited<ReturnType<typeof createTestServices>>} Services */

/**
 * Runs `change` and keeps its transaction open.
 *
 * @param {Services} t - The services
 * @param {() => Promise<unknown>} change - What to do in it
 * @returns {Promise<() => Promise<void>>} Commits it
 */
const holdOpen = async (t, change) => {
  const changed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = t.store.tx(async () => {
    await change();
    changed.resolve(undefined);
    await release.promise;
  });
  await Promise.race([changed.promise, finished]);

  return async () => {
    release.resolve(undefined);
    await finished;
  };
};

/**
 * Holds a session's row while `first` and then `second` get under way, so that
 * both run at once when it is let go.
 *
 * @param {Services} t - The services
 * @param {string} sessionId - Whose row
 * @param {[() => Promise<unknown>, () => Promise<unknown>]} both - The two
 * @returns {Promise<PromiseSettledResult<unknown>[]>} How each ended
 */
const atOnce = async (t, sessionId, [first, second]) => {
  const commit = await holdOpen(t, () =>
    t.store.get(
      `SELECT id_hash FROM web_sessions WHERE id_hash = ?${forUpdate(t.store)}`,
      [hash('sha256', sessionId)]
    )
  );
  const one = Promise.allSettled([first()]);
  await sleep(100);
  const two = Promise.allSettled([second()]);
  await sleep(100);
  await commit();
  const ended = await Promise.all([one, two]);

  return ended.flat();
};

/**
 * Two owners; the first holds the passkeys `cred-1` and `cred-2`, both just
 * used.
 *
 * @param {Services} t - The services
 * @returns {Promise<{ ana: string, bob: string }>} Their ids
 */
const twoPasskeys = async t => {
  const { people, webSessions } = t.services;
  const ana = await people.create({ name: 'Ana', roles: ['owner'] });
  const bob = await people.create({ name: 'Bob', roles: ['owner'] });

  for (const id of ['cred-1', 'cred-2']) {
    await webSessions.addCredential({
      id,
      userLabel: id,
      personId: ana.id,
      publicKey: new Uint8Array([1]),
    });
    await webSessions.touchCredential(id, 1);
  }

  return { ana: ana.id, bob: bob.id };
};

for (const driver of DRIVERS) {
  describe(`web sessions and passkeys changed at once (${driver})`, () => {
    /** @type {Services} */
    let t;
    /** @type {string} */
    let ana;
    /** @type {string} */
    let bob;
    const ttlMs = 60_000;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      ({ ana, bob } = await twoPasskeys(t));
    });
    afterEach(() => t.cleanup());

    /**
     * Signs in with a passkey.
     *
     * @param {string} credentialId - Which
     * @param {string} [previous] - The session the browser still had
     * @returns {Promise<string>} The new session's id
     */
    const signIn = async (credentialId, previous) => {
      const session = await t.services.webSessions.create({
        credentialId,
        previous,
        ttlMs,
      });

      return session.sessionId;
    };

    for (const [what, change] of /** @type {const} */ ([
      ['removed', () => t.services.webSessions.removeCredential('cred-2')],
      [
        'moved',
        () =>
          t.services.webSessions.updateCredential('cred-2', { personId: bob }),
      ],
    ])) {
      it(`takes no confirmation from a passkey that is being ${what}`, async () => {
        const session = await signIn('cred-1');
        const commit = await holdOpen(t, change);
        const confirming = t.services.webSessions.confirm(session, {
          personId: ana,
          credentialId: 'cred-2',
          ttlMs,
        });
        await sleep(100);
        await commit();
        const confirmed = await confirming;
        assert.equal(confirmed, null);
      });
    }

    it('takes no sign-in with a passkey that is being removed', async () => {
      const commit = await holdOpen(t, () =>
        t.services.webSessions.removeCredential('cred-2')
      );
      const refused = assert.rejects(signIn('cred-2'), {
        code: 'E_UNAUTHENTICATED',
      });
      await sleep(100);
      await commit();
      await refused;
    });

    it('takes no sign-in with a passkey that was removed since it was checked', async () => {
      const session = await signIn('cred-1');
      await t.services.webSessions.removeCredential('cred-2');

      await assert.rejects(signIn('cred-2', session), {
        code: 'E_UNAUTHENTICATED',
      });
      const left = await t.services.webSessions.list();
      assert.equal(left.length, 1);
    });

    for (const [what, remove] of /** @type {const} */ ([
      ['passkey', () => t.services.webSessions.removeCredential('cred-1')],
      ['person', () => t.services.people.remove(ana)],
    ])) {
      it(`removes a ${what} while its browser signs in again`, async () => {
        const session = await signIn('cred-1');
        const [removed, signedIn] = await atOnce(t, session, [
          remove,
          () => signIn('cred-1', session),
        ]);
        assert.equal(removed?.status, 'fulfilled');
        // It may find its passkey gone, but neither may wait for the other.
        assert.notEqual(
          signedIn?.status === 'rejected' && signedIn.reason.code,
          '40P01'
        );
        const left = await t.services.webSessions.list();
        assert.deepEqual(left, []);
      });
    }

    it('removes a passkey while a browser changes over to it', async () => {
      const session = await signIn('cred-2');
      const ended = await atOnce(t, session, [
        () => signIn('cred-1', session),
        () => t.services.webSessions.removeCredential('cred-1'),
      ]);
      assert.deepEqual(
        ended.map(result => result.status),
        ['fulfilled', 'fulfilled']
      );
      const left = await t.services.webSessions.list();
      assert.deepEqual(left, []);
    });

    it('looks up a browser for notifications while it signs in again', async () => {
      const session = await signIn('cred-1');
      const ended = await atOnce(t, session, [
        () =>
          t.services.pushDevices.check(
            ana,
            hash('sha256', session),
            'https://push.example/endpoint'
          ),
        () => signIn('cred-1', session),
      ]);
      assert.deepEqual(
        ended.map(result => result.status),
        ['fulfilled', 'fulfilled']
      );
    });

    it('moves a passkey while its browser signs out', async () => {
      const session = await signIn('cred-1');
      await t.store.run(
        `INSERT INTO push_devices (id, person_id, credential_id, session_hash, label, endpoint_digest, sealed, sent, created_at)
         VALUES ('device', ?, 'cred-1', ?, 'browser', 'digest', 'sealed', '[]', 0)`,
        [ana, hash('sha256', session)]
      );
      const ended = await atOnce(t, session, [
        () => t.services.webSessions.revoke(session),
        () =>
          t.services.webSessions.updateCredential('cred-1', { personId: bob }),
      ]);
      assert.deepEqual(
        ended.map(result => result.status),
        ['fulfilled', 'fulfilled']
      );
    });

    it('removes a passkey while every session is ended', async () => {
      await signIn('cred-2');
      const session = await signIn('cred-1');
      const ended = await atOnce(t, session, [
        () => t.services.webSessions.removeCredential('cred-1'),
        () => t.services.webSessions.revokeAll(),
      ]);
      assert.deepEqual(
        ended.map(result => result.status),
        ['fulfilled', 'fulfilled']
      );
    });
  });

  describe(`web sessions service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('ends link codes with the passkey that may have confirmed them', async () => {
      const { people, webSessions } = t.services;
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      const bob = await people.create({ name: 'Bob', roles: ['owner'] });
      for (const end of [
        () => webSessions.removeCredential('gone'),
        () => webSessions.updateCredential('gone', { personId: bob.id }),
      ]) {
        await webSessions.addCredential({
          id: 'gone',
          userLabel: 'laptop',
          personId: ana.id,
          publicKey: new Uint8Array([1]),
        });
        const { code } = await people.createLinkCode(ana.id);
        await end();
        const linked = await people.redeemLinkCode(code, 'telegram', '42');
        assert.equal(linked, null);
        await webSessions.removeCredential('gone').catch(() => {});
      }
    });

    it('ends link codes when sessions are ended, but not at a sign-out', async () => {
      const { people, webSessions } = t.services;
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      await webSessions.addCredential({
        id: 'key',
        userLabel: 'laptop',
        personId: ana.id,
        publicKey: new Uint8Array([1]),
      });
      let user = 0;
      /**
       * @param {(sessionId: string) => Promise<unknown>} end - Ends sessions
       * @returns {Promise<boolean>} Whether a code made before still links
       */
      const stillLinks = async end => {
        const { sessionId } = await webSessions.create({
          credentialId: 'key',
          ttlMs: MINUTE_MS,
        });
        const { code } = await people.createLinkCode(ana.id);
        await end(sessionId);
        user += 1;
        const linked = await people.redeemLinkCode(
          code,
          'telegram',
          String(user)
        );
        return linked !== null;
      };

      const signedOut = await stillLinks(id => webSessions.revoke(id));
      assert.equal(signedOut, true);
      const ended = await stillLinks(id =>
        webSessions.revokeByHash(hash('sha256', id))
      );
      assert.equal(ended, false);
      const all = await stillLinks(() => webSessions.revokeAll());
      assert.equal(all, false);
    });

    it('keeps what a page sends beside its cookie across confirmations and members', async () => {
      const { people, webSessions } = t.services;
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      await webSessions.addCredential({
        id: 'key',
        userLabel: 'laptop',
        personId: ana.id,
        publicKey: new Uint8Array([1]),
      });
      const { sessionId } = await webSessions.create({
        credentialId: 'key',
        ttlMs: 60_000,
      });
      const renewed = await webSessions.confirm(sessionId, {
        personId: ana.id,
        ttlMs: 60_000,
      });
      assert.ok(renewed);
      const held = webSessions.browserKeys(sessionId);
      assert.deepEqual(webSessions.browserKeys(renewed.sessionId), held);
      assert.notEqual(held.key, held.view);
      // Nothing of it is kept, so a restart or another member finds the same.
      const again = await createTestServices({ driver });
      assert.deepEqual(again.services.webSessions.browserKeys(sessionId), held);
      await again.cleanup();
    });

    it('hashed sessions with sliding expiry, setup code, invites and credentials', async () => {
      const owner = await t.services.people.create({
        name: 'Owner',
        roles: ['owner'],
      });
      const credential = await t.services.webSessions.addCredential({
        id: 'cred-1',
        userLabel: 'laptop',
        personId: owner.id,
        publicKey: new Uint8Array([1, 2, 3]),
        transports: ['internal'],
      });
      assert.deepEqual([...credential.publicKey], [1, 2, 3]);
      assert.equal(credential.personId, owner.id);
      assert.equal(credential.personName, 'Owner');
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
      assert.equal(session?.personId, owner.id);
      assert.equal(session?.personName, 'Owner');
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
      const closed = await t.services.webSessions.completeSetup();
      assert.equal(closed, true);
      const again = await t.services.webSessions.completeSetup();
      assert.equal(again, false, 'only one call closes setup');
      const done = await t.services.webSessions.verifySetupCode(
        String(setup?.code)
      );
      assert.equal(done, false);
      const noMore = await t.services.webSessions.createSetupCode();
      assert.equal(noMore, null);

      const invite = await t.services.webSessions.createInvite({
        personId: owner.id,
        label: 'phone',
        ttlMs: 1000,
        by: 'cli',
      });
      const checked = await t.services.webSessions.checkInvite(invite.code);
      assert.equal(checked?.label, 'phone');
      assert.deepEqual(checked?.person, { id: owner.id, name: 'Owner' });
      const consumed = await t.services.webSessions.consumeInvite(invite.code);
      assert.deepEqual(consumed, {
        label: 'phone',
        personId: owner.id,
        by: 'cli',
      });
      const twice = await t.services.webSessions.consumeInvite(invite.code);
      assert.equal(twice, null);
    });

    it('a confirmed session gets a new id, the old one ends, and its key stays', async () => {
      const { people, webSessions } = t.services;
      const owner = await people.create({ name: 'Owner', roles: ['owner'] });
      await webSessions.addCredential({
        id: 'cred-1',
        userLabel: 'laptop',
        personId: owner.id,
        publicKey: new Uint8Array([1]),
      });
      const ttlMs = 60_000;
      const first = await webSessions.create({ credentialId: 'cred-1', ttlMs });
      const before = await webSessions.verify(first.sessionId, { ttlMs });
      assert.ok(before);
      /** @type {string[]} */
      const revoked = [];
      t.events.onRevocation(key => revoked.push(key));

      const stranger = await webSessions.confirm(first.sessionId, {
        personId: 'pe_other',
        ttlMs,
      });
      assert.equal(stranger, null, 'somebody else confirms nothing');
      t.clock.advance(1000);
      let { idHash } = before;
      let { sessionId } = first;

      for (const round of [1, 2]) {
        const renewed = await webSessions.confirm(sessionId, {
          personId: owner.id,
          ttlMs,
        });
        assert.ok(renewed, String(round));
        const old = await webSessions.verify(sessionId, { ttlMs });
        assert.equal(old, null, String(round));
        assert.equal(revoked.at(-1), `session:${idHash}`);
        const now = await webSessions.verify(renewed.sessionId, { ttlMs });
        assert.equal(now?.key, before.key, String(round));
        assert.notEqual(now?.idHash, idHash);
        assert.equal(now?.createdAt, t.clock.now());
        ({ idHash } = now);
        ({ sessionId } = renewed);
      }

      t.clock.advance(ttlMs + 1);
      const late = await webSessions.confirm(sessionId, {
        personId: owner.id,
        ttlMs,
      });
      assert.equal(late, null, 'one that ended stays ended');
      const other = await webSessions.create({ credentialId: 'cred-1', ttlMs });
      const apart = await webSessions.verify(other.sessionId, { ttlMs });
      assert.notEqual(apart?.key, before.key);
    });

    it('a passkey that goes takes the confirmations it may have given along, and no session', async () => {
      const { people, webSessions } = t.services;
      const owner = await people.create({ name: 'Owner', roles: ['owner'] });
      const other = await people.create({ name: 'Other', roles: ['owner'] });
      const ttlMs = 60_000;
      const now = t.clock.now();
      const ids = /** @type {const} */ ([
        ['cred-1', owner.id],
        ['cred-2', owner.id],
        ['cred-3', owner.id],
        ['unused', owner.id],
        ['cred-4', other.id],
      ]);

      for (const [id, personId] of ids) {
        await webSessions.addCredential({
          id,
          userLabel: id,
          personId,
          publicKey: Buffer.from('k'),
        });
      }

      const mine = await webSessions.create({ credentialId: 'cred-1', ttlMs });
      const theirs = await webSessions.create({
        credentialId: 'cred-4',
        ttlMs,
      });
      await webSessions.removeCredential('unused');
      const still = await webSessions.verify(mine.sessionId, { ttlMs });
      assert.equal(still?.createdAt, now);
      await webSessions.touchCredential('cred-2', 1);
      await webSessions.removeCredential('cred-2');
      const left = await webSessions.verify(mine.sessionId, { ttlMs });
      assert.ok(
        left && now - left.createdAt > DEFAULT_CONFIRM_MINUTES * MINUTE_MS
      );
      const apart = await webSessions.verify(theirs.sessionId, { ttlMs });
      assert.equal(apart?.createdAt, now);

      const confirmed = await webSessions.confirm(mine.sessionId, {
        personId: owner.id,
        ttlMs,
      });
      assert.ok(confirmed);
      await webSessions.touchCredential('cred-3', 1);
      await webSessions.updateCredential('cred-3', { personId: other.id });
      const moved = await webSessions.verify(confirmed.sessionId, { ttlMs });
      assert.ok(
        moved && now - moved.createdAt > DEFAULT_CONFIRM_MINUTES * MINUTE_MS
      );
      await webSessions.removeCredential('cred-1');
      const ended = await webSessions.verify(confirmed.sessionId, { ttlMs });
      assert.equal(ended, null);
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
          personId: alice.id,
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

    it('lets one of two racing first passkeys in, with a new owner', async () => {
      const ended = await raceFirstPasskeys(t, [
        { name: 'Alice' },
        { name: 'Mallory' },
      ]);
      assert.deepEqual(ended, ['E_CONFLICT', 'in']);
      const owners = await t.services.people.withRoles(['owner']);
      assert.equal(owners.length, 1, 'the loser adds no owner');
      const passkeys = await t.services.webSessions.listCredentials();
      assert.equal(passkeys.length, 1);
      const state = await t.services.webSessions.setupState();
      assert.equal(state.completed, true);
    });

    it('lets one of two racing first passkeys in, for an existing owner', async () => {
      await t.services.people.create({ name: 'Ana', roles: ['owner'] });
      const ended = await raceFirstPasskeys(t, ['Ana', 'Ana']);
      assert.deepEqual(ended, ['E_CONFLICT', 'in']);
      const passkeys = await t.services.webSessions.listCredentials();
      assert.equal(passkeys.length, 1);
    });

    it('keeps the last passkey when removals race, whoever holds it', async () => {
      const ana = await t.services.people.create({ name: 'Ana' });
      const bob = await t.services.people.create({ name: 'Bob' });
      for (const person of [ana, bob]) {
        const id = person.name === 'Ana' ? 'a' : 'b';
        await t.services.webSessions.addCredential({
          id,
          userLabel: id,
          personId: person.id,
          publicKey: new Uint8Array([1]),
        });
      }
      const results = await Promise.allSettled([
        t.services.webSessions.removeCredential('a', { keepLast: true }),
        t.services.people.remove(bob.id, { keepLastPasskey: true }),
      ]);
      assert.deepEqual(results.map(result => result.status).toSorted(), [
        'fulfilled',
        'rejected',
      ]);
      const left = await t.services.webSessions.listCredentials();
      assert.equal(left.length, 1);
      const unchecked = await t.services.webSessions.removeCredential(
        left[0]?.id ?? ''
      );
      assert.equal(unchecked.id, left[0]?.id);
    });

    it('withdraws the links a person made for themselves with a passkey that goes', async () => {
      const { people, webSessions } = t.services;
      const ana = await people.create({ name: 'Ana' });
      const bob = await people.create({ name: 'Bob' });
      for (const id of ['moved', 'removed']) {
        await webSessions.addCredential({
          id,
          userLabel: id,
          personId: ana.id,
          publicKey: new Uint8Array([1]),
        });
      }
      const others = [
        { personId: ana.id, label: 'by bob', by: bob.id },
        { personId: bob.id, label: 'for bob', by: ana.id },
      ];
      for (const input of others) {
        await webSessions.createInvite(input);
      }
      const own = { personId: ana.id, label: 'own', by: ana.id };
      for (const change of [
        () => webSessions.updateCredential('moved', { personId: bob.id }),
        () => webSessions.removeCredential('removed'),
      ]) {
        await webSessions.createInvite(own);
        await webSessions.updateCredential('removed', { userLabel: 'desk' });
        const before = await webSessions.listInvites();
        assert.equal(before.length, 3, 'a new name withdraws nothing');
        await change();
        const left = await webSessions.listInvites();
        assert.deepEqual(left.map(invite => invite.label).toSorted(), [
          'by bob',
          'for bob',
        ]);
      }
    });

    it("renames and moves passkeys, never to someone who doesn't exist", async () => {
      const ana = await t.services.people.create({ name: 'Ana' });
      const bob = await t.services.people.create({ name: 'Bob' });
      await t.services.webSessions.addCredential({
        id: 'key',
        userLabel: 'key',
        personId: ana.id,
        publicKey: new Uint8Array([1]),
      });
      const moved = await t.services.webSessions.updateCredential('key', {
        personId: bob.id,
        userLabel: 'yubikey',
      });
      assert.equal(moved.after.personName, 'Bob');
      assert.equal(moved.after.userLabel, 'yubikey');
      assert.equal(moved.before.personName, 'Ana');
      assert.equal(moved.before.userLabel, 'key');
      const mine = await t.services.webSessions.listCredentials({
        personId: bob.id,
      });
      assert.equal(mine.length, 1);
      await assert.rejects(
        t.services.webSessions.updateCredential('key', { personId: 'pe_x' }),
        { code: 'E_NOT_FOUND' }
      );
      await assert.rejects(
        t.services.webSessions.addCredential({
          id: 'other',
          userLabel: 'x',
          personId: 'pe_x',
          publicKey: new Uint8Array([1]),
        }),
        { code: 'E_NOT_FOUND' }
      );
      await assert.rejects(
        t.services.webSessions.createInvite({ personId: 'pe_x' }),
        { code: 'E_NOT_FOUND' }
      );
      const invites = await t.services.webSessions.listInvites({
        personId: bob.id,
      });
      assert.equal(invites.length, 0);
    });
  });
}
