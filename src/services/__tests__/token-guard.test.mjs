import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { authOfToken } from '#api/auth/rights.mjs';
import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { createTokenGuardService } from '#services/token-guard.mjs';
import { createTransactor } from '#services/transactor.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { StoreDriver } from '#test/types.d.ts' */

/**
 * A token as its caller is let in.
 *
 * @param {string} id - Its id
 * @returns {any} The caller
 */
const caller = id => ({
  via: 'token',
  actor: 'token:script',
  tokenId: id,
  principal: id,
});

/**
 * One request of a token, from its start to its end.
 *
 * @param {any} guard - The token guard
 * @param {string} id - The token
 * @param {string} address - Where it comes from
 * @returns {void}
 */
const visit = (guard, id, address) => {
  const request = guard.arrive(caller(id), {
    address,
    client: 'script',
    kind: 'read',
  });

  guard.leave(request, 200);
};

for (const driver of /** @type {StoreDriver[]} */ (DRIVERS)) {
  describe(`token guard on ${driver}`, () => {
    it('adds up what it saved and keeps the latest 20 addresses', async t => {
      const made = await createTestServices({ driver });
      t.after(made.cleanup);

      const { services, clock, store } = made;
      const guard = services.tokenGuard;
      const { id } = await services.tokens.create({
        label: 'box',
        role: 'node',
      });

      visit(guard, id, '192.0.2.1');
      await guard.flush();
      await clock.advance(1000);
      visit(guard, id, '192.0.2.1');
      await guard.flush();

      const first = await guard.usedFrom();
      const [source] = first.get(id)?.sources ?? [];

      assert.equal(source?.count, 2);
      assert.equal(source.lastSeen - source.firstSeen, 1000);
      assert.equal(first.get(id)?.activity.read, 2);

      for (let i = 2; i <= 25; i += 1) {
        await clock.advance(1000);
        visit(guard, id, `192.0.2.${i}`);
        await guard.flush();
      }

      const rows = await store.all('SELECT address FROM token_sources');
      assert.equal(rows.length, 20);
      assert.ok(!rows.some(row => row.address === '192.0.2.1'));

      await clock.advance(31 * DAY_MS);
      await guard.prune();

      const kept = await guard.usedFrom();
      assert.equal(kept.get(id)?.activity.read, 0);
      assert.equal(kept.get(id)?.sources.length, 20);
    });

    it('saves each person of a signed-in client apart', async t => {
      const made = await createTestServices({ driver });
      t.after(made.cleanup);

      const { services } = made;
      const guard = services.tokenGuard;
      const used = [];

      for (const [personId, address] of [
        ['pe_one', '192.0.2.1'],
        ['pe_two', '192.0.2.2'],
      ]) {
        await addOwner(made, personId);

        const { id, token } = await services.tokens.createOAuth({
          clientId: 'cli_shared',
          personId,
          permissions: [],
          label: 'oauth:App (cli_shared)',
          ttl: HOUR_MS,
        });
        const identity = await services.tokens.verify(token);
        const auth = authOfToken(/** @type {any} */ (identity));
        const request = guard.arrive(auth, { address, kind: 'read' });

        guard.leave(request, 200);
        used.push({ id, address });
      }

      await guard.flush();

      const saved = await guard.usedFrom();

      for (const { id, address } of used) {
        const addresses = saved.get(id)?.sources.map(source => source.address);

        assert.deepEqual(addresses, [address]);
        assert.equal(saved.get(id)?.activity.read, 1);
      }
    });

    it('judges by the address it saved, and reports to the log', async t => {
      const made = await createTestServices({ driver });
      t.after(made.cleanup);

      const { services, clock, store } = made;
      const guard = services.tokenGuard;
      const { id } = await services.tokens.create({
        label: 'box',
        role: 'node',
      });

      /** @type {string[]} */
      const answers = [];
      /**
       * @returns {Promise<string[]>} The rules noted after one more action,
       * which resolves or rejects as the guard answered it
       */
      const acted = async () => {
        const request = guard.arrive(caller(id), {
          address: '192.0.2.1',
          client: 'script',
          kind: 'change',
        });
        const { promise, resolve } = Promise.withResolvers();

        guard.within(request, () =>
          resolve(guard.sensitive(caller(id), { line: 'updates' }))
        );
        const answer = await Promise.allSettled([promise]);

        answers.push(answer[0].status);
        guard.leave(request, 200);
        await guard.flush();

        const entries = await store.all(
          "SELECT data FROM audit WHERE action = 'token.guard' ORDER BY at"
        );

        return entries.map(entry =>
          typeof entry.data === 'string'
            ? JSON.parse(entry.data).rule
            : entry.data.rule
        );
      };

      const early = await acted();
      assert.deepEqual(early, ['new-address']);
      assert.deepEqual(answers, ['rejected']);

      await clock.advance(DAY_MS);

      const later = await acted();
      assert.deepEqual(later, ['new-address']);
      assert.deepEqual(answers, ['rejected', 'fulfilled']);
    });

    it('lists what it refused, tells once and forgets it once allowed', async t => {
      const made = await createTestServices({ driver });
      t.after(made.cleanup);

      const { services, clock, store } = made;
      const guard = services.tokenGuard;
      const box = await services.tokens.create({ label: 'box', role: 'node' });
      const id = box.id;

      /**
       * @param {string} sentence - What is tried
       * @returns {Promise<void>} Once the guard answered
       */
      const act = async sentence => {
        const request = guard.arrive(caller(id), {
          address: '192.0.2.1',
          client: 'script',
          kind: 'change',
        });
        const { promise, resolve } = Promise.withResolvers();

        guard.within(request, () =>
          resolve(guard.sensitive(caller(id), { line: 'updates', sentence }))
        );
        await assert.rejects(Promise.resolve(promise), /Held by the guard/);
      };

      for (let i = 0; i < 25; i += 1) {
        await clock.advance(1000);
        await act(`Update ${i}`);
        await guard.flush();
      }

      const held = await guard.usedFrom();
      const [hold, ...others] = held.get(id)?.held ?? [];
      assert.deepEqual([hold?.tried, others], ['Update 24', []]);

      const alerts = await services.eventsLog.list({ types: ['alert'] });
      assert.deepEqual(
        alerts.map(alert => alert.data.kind),
        ['token.address', 'token.guard']
      );

      await guard.allow({ tokenId: id, address: '192.0.2.1', by: 'cli' });

      const after = await guard.usedFrom();
      assert.deepEqual(after.get(id)?.held, []);
      assert.equal(after.get(id)?.sources[0]?.allowedBy, 'cli');

      await clock.advance(8 * DAY_MS);
      await guard.prune();

      const marks = await store.all('SELECT reason FROM token_marks');
      assert.deepEqual(marks, []);
    });
  });
}

describe('token guard while nothing can be saved', () => {
  it('keeps no more than 1000 reports waiting', async t => {
    const made = await createTestServices();
    t.after(made.cleanup);

    const { store, clock, events, nodeId } = made;

    // Just upgraded: an unknown address is only reported, so reports wait.
    await store.run(
      "INSERT INTO token_marks (token_id, reason, at) VALUES ('', 'upgraded', ?)",
      [clock.now()]
    );

    const tx = createTransactor({ store, events, nodeId, clock });
    /** @type {(() => Promise<void>) | null} What happens during a failed save */
    let outage = null;
    const guard = createTokenGuardService(
      /** @type {any} */ ({
        store,
        clock,
        log: { warn: () => {} },
        tx: {
          ...tx,
          run: async (/** @type {() => Promise<void>} */ work) => {
            if (outage) {
              await outage();
              throw new Error('the database is away');
            }

            return tx.run(work);
          },
        },
      })
    );

    /**
     * One sensitive action of each of 600 tokens.
     *
     * @param {string} name - What their ids start with
     * @returns {Promise<void>}
     */
    const act = async name => {
      for (let i = 0; i < 600; i += 1) {
        const id = `${name}_${i}`;
        const request = guard.arrive(caller(id), {
          address: '192.0.2.1',
          client: 'script',
          kind: 'change',
        });
        const { promise, resolve } = Promise.withResolvers();

        guard.within(request, () =>
          resolve(guard.sensitive(caller(id), { line: 'updates' }))
        );
        await promise;
      }
    };

    await act('before');
    outage = () => act('during');
    await assert.rejects(guard.flush(), /away/);
    outage = null;
    await guard.flush();

    const entries = await store.all(
      "SELECT target FROM audit WHERE action = 'token.guard'"
    );
    assert.equal(entries.length, 1000);
  });
});
