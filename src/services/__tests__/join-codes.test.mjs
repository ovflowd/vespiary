import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { JOIN_CODES, TOKEN_BINDINGS } from '../constants.mjs';

/** @import { TokenRole } from '../token-models.d.ts' */

const HOUR_MS = 3_600_000;
const ENDED = { code: 'E_UNAUTHENTICATED' };

/**
 * How several joins ended. A code of the store, such as postgres's for a
 * deadlock, would mean they did not wait for each other.
 *
 * @param {PromiseSettledResult<unknown>[]} joins - The joins
 * @returns {string[]} `in`, or the error's code, sorted
 */
const outcomes = joins =>
  joins
    .map(join => (join.status === 'fulfilled' ? 'in' : join.reason.code))
    .toSorted();

for (const driver of DRIVERS) {
  describe(`join codes (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let s;
    beforeEach(async () => {
      s = await createTestServices({ driver });
    });
    afterEach(() => s.cleanup());

    /**
     * Opens the connections calls at the same moment need. Without it, one on
     * the first connection is done before postgres let the others in.
     *
     * @returns {Promise<void>}
     */
    const openConnections = async () => {
      const wait = driver === 'postgres' ? 'SELECT pg_sleep(0.2)' : 'SELECT 1';
      await Promise.all(Array.from({ length: 8 }, () => s.store.all(wait)));
    };

    /**
     * @param {number | null} [ttl] - How long the node works
     * @returns {Promise<{ id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }>} The new join code.
     */
    const make = (ttl = null) =>
      s.services.joinCodes.create({ label: 'box', ownerId: 'cli', ttl });

    /**
     * Swaps a code that can still be used.
     *
     * @param {string} id - The code
     * @returns {ReturnType<typeof make>} The new token
     */
    const swap = async id => {
      const token = await s.services.joinCodes.swap(id);
      assert.ok(token);

      return token;
    };

    /**
     * @param {{ token: string }} token - A code or node token
     * @returns {Promise<boolean>} True if the token is accepted.
     */
    const works = async ({ token }) => {
      const verified = await s.services.tokens.verify(token);

      return verified !== null;
    };

    it('stop after 24 hours unless a machine joined, whatever they were swapped for', async () => {
      const unused = await make();
      const started = await make();
      const waiting = await swap(started.id);
      const code = await make();
      const joined = await swap(code.id);
      s.clock.advance(23 * HOUR_MS);
      const late = await swap(started.id);
      await s.services.joinCodes.bind(joined.id, 'n_joined');
      s.clock.advance(HOUR_MS);

      for (const token of [unused, started, waiting, late, code]) {
        const alive = await works(token);
        assert.equal(alive, false);
      }
      await assert.rejects(s.services.joinCodes.swap(unused.id), ENDED);
      const alive = await works(joined);
      assert.equal(alive, true);
    });

    it('leave a node the time it was given, from its join', async () => {
      const code = await make(48 * HOUR_MS);
      const token = await swap(code.id);
      s.clock.advance(HOUR_MS);
      await s.services.joinCodes.bind(token.id, 'n_ttl');

      s.clock.advance(48 * HOUR_MS - 1);
      const before = await works(token);
      s.clock.advance(1);
      const after = await works(token);

      assert.deepEqual([before, after], [true, false]);
    });

    it('end at the latest when they were told to, joined or not', async () => {
      const until = s.clock.now() + 2 * HOUR_MS;
      const options = { label: 'box', ownerId: 'cli', until };
      const unused = await s.services.joinCodes.create({
        ...options,
        ttl: null,
      });
      assert.equal(unused.expiresAt, until);
      const joined = [];

      for (const ttl of [null, 48 * HOUR_MS]) {
        const code = await s.services.joinCodes.create({ ...options, ttl });
        const token = await swap(code.id);
        joined.push(token);
      }

      s.clock.advance(HOUR_MS);
      for (const [n, { id }] of joined.entries()) {
        await s.services.joinCodes.bind(id, `n_${n}`);
        const { expiresAt } = await s.services.tokens.get(id);
        assert.equal(expiresAt, until);
      }
    });

    it('end no later than told, however long making them takes', async t => {
      const { now } = s.clock;
      let reads = 0;
      t.mock.method(s.clock, 'now', () => now.call(s.clock) + reads++);
      const until = now.call(s.clock) + HOUR_MS;
      const code = await s.services.joinCodes.create({
        label: 'box',
        ttl: null,
        until,
      });
      assert.equal(code.expiresAt, until);
      const token = await swap(code.id);
      assert.equal(token.expiresAt, until);
    });

    it('let nobody in once the API token they were made with is revoked or gone', async () => {
      for (const prune of [false, true]) {
        const maker = await s.services.tokens.create({
          label: 'stolen',
          role: 'admin',
        });
        const code = await s.services.joinCodes.create({
          label: 'box',
          ttl: null,
          madeWith: maker.id,
        });
        const token = await swap(code.id);
        await s.services.tokens.revoke(maker.id);

        if (prune) {
          await s.services.tokens.prune();
        }

        await assert.rejects(s.services.joinCodes.swap(code.id), ENDED);
        await assert.rejects(s.services.joinCodes.bind(token.id, 'n_x'), ENDED);
      }
    });

    it('end the token they were last swapped for, so the last machine that asked gets in', async () => {
      const code = await make();
      const first = await swap(code.id);
      const second = await swap(code.id);

      await assert.rejects(
        s.services.joinCodes.bind(first.id, 'n_first'),
        ENDED
      );
      await s.services.joinCodes.bind(second.id, 'n_second');

      const alive = await works(second);
      assert.equal(alive, true);
      const audits = await s.services.audit.list({ action: 'token.revoke' });
      assert.deepEqual(
        audits.map(({ target, data }) => [target, data?.reason]),
        [
          [code.id, 'its join code was used'],
          [first.id, 'its join code was swapped again'],
        ]
      );
    });

    it('have one live token however often they are swapped', async () => {
      const code = await make();
      await openConnections();
      const swaps = await Promise.all(
        Array.from({ length: 10 }, () => swap(code.id))
      );

      const listed = await s.services.tokens.list();
      assert.equal(listed.length, 2);
      const live = swaps.filter(({ id }) =>
        listed.some(token => token.id === id)
      );
      assert.equal(live.length, 1);
    });

    it('let in one machine when two join at the same moment', async () => {
      const code = await make();
      const swapped = await swap(code.id);
      const tokens = [code, swapped];
      await openConnections();
      const joins = await Promise.allSettled(
        tokens.map((token, at) =>
          s.services.joinCodes.bind(token.id, `n_twin${at}`)
        )
      );

      assert.deepEqual(outcomes(joins), ['E_UNAUTHENTICATED', 'in']);
      const winner = joins.findIndex(({ status }) => status === 'fulfilled');
      for (const [at, token] of tokens.entries()) {
        const alive = await works(token);
        assert.equal(alive, at === winner);
        const bound = await s.services.kv.get(TOKEN_BINDINGS, token.id);
        assert.equal(bound, at === winner ? `n_twin${at}` : undefined);
      }
      const left = await s.services.kv.keys(JOIN_CODES);
      assert.deepEqual(left, []);
    });

    it('let in one of two machines that join with the code itself', async () => {
      const code = await make();
      await openConnections();
      const joins = await Promise.allSettled(
        ['n_twin0', 'n_twin1'].map(nodeId =>
          s.services.joinCodes.bind(code.id, nodeId)
        )
      );

      assert.deepEqual(outcomes(joins), ['E_CONFLICT', 'in']);
    });

    it('leave one machine a token when others ask while it joins', async () => {
      const code = await make();
      const token = await swap(code.id);
      await openConnections();
      const [join, ...swaps] = await Promise.allSettled([
        s.services.joinCodes.bind(token.id, 'n_first'),
        ...Array.from({ length: 5 }, () => s.services.joinCodes.swap(code.id)),
      ]);

      const joined = await works(token);
      assert.equal(joined, join.status === 'fulfilled');
      let live = 0;
      for (const result of swaps) {
        // Never null, which would tell `init` to keep the ended code.
        if (result.status === 'fulfilled') {
          assert.ok(result.value);
          const alive = await works(result.value);
          live += Number(alive);
        } else {
          assert.equal(result.reason.code, 'E_UNAUTHENTICATED');
        }
      }
      assert.equal(live, joined ? 0 : 1, 'the machine that joined or the last');
    });

    it('end the token they were swapped for when revoked before the join', async () => {
      const code = await make();
      const token = await swap(code.id);
      await s.services.tokens.revoke(code.id);

      await assert.rejects(
        s.services.joinCodes.bind(token.id, 'n_late'),
        ENDED
      );
      const bound = await s.services.kv.get(TOKEN_BINDINGS, token.id);
      assert.equal(bound, undefined);
    });

    it('end with the owner who made them, also while a machine swaps one', async () => {
      const { people, joinCodes, tokens } = s.services;
      await people.create({ name: 'Stays', roles: ['owner'] });
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      const code = await joinCodes.create({
        label: 'box',
        ownerId: ana.id,
        ttl: null,
      });
      const other = await joinCodes.create({
        label: 'joined',
        ownerId: ana.id,
        ttl: null,
      });
      const waiting = await swap(code.id);
      const joined = await swap(other.id);
      await joinCodes.bind(joined.id, 'n_joined');
      const listed = await tokens.list();
      assert.equal(
        listed.find(({ id }) => id === waiting.id)?.createdBy,
        'Ana'
      );

      await openConnections();
      const [, ...swaps] = await Promise.allSettled([
        people.update(ana.id, { roles: ['member'] }),
        ...Array.from({ length: 5 }, () => joinCodes.swap(code.id)),
      ]);

      const made = swaps.flatMap(result =>
        result.status === 'fulfilled' && result.value ? [result.value] : []
      );
      for (const token of [code, waiting, ...made]) {
        const alive = await works(token);
        assert.equal(alive, false);
      }
      const alive = await works(joined);
      assert.equal(alive, true);
    });

    it('are swapped only while unused, and other node tokens never', async () => {
      const plain = await s.services.tokens.create({
        label: 'helm',
        role: 'node',
      });
      const code = await make();
      const token = await swap(code.id);
      const direct = await make();
      await s.services.joinCodes.bind(direct.id, 'n_direct');

      for (const { id } of [plain, token, direct]) {
        const swapped = await s.services.joinCodes.swap(id);
        assert.equal(swapped, null);
      }

      s.clock.advance(1000 * HOUR_MS);
      await s.services.joinCodes.bind(plain.id, 'n_helm');
      const alive = await works(plain);
      assert.equal(alive, true, 'a token made by hand has no 24 hours');
    });

    it('leave nothing behind once pruned', async () => {
      const code = await make();
      await swap(code.id);
      s.clock.advance(1000 * HOUR_MS);
      await s.services.tokens.prune();

      const left = await s.services.kv.keys(JOIN_CODES);
      assert.deepEqual(left, []);
    });
  });
}
