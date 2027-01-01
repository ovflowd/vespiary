import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FILES_QUEUE_NS } from '#cluster/files/constants.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { tokenRefusal } from '#git/queue/token-approval.mjs';
import { migrate } from '#store/migrate.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { digestOf } from '../person-tokens.mjs';
import { assertMayStillRemove } from '../removal-asker.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { TokenRole } from '../types.d.ts' */

const OPERATOR = ['ask', 'request', 'queue', 'steer', 'operate'];
const NOT_CONVERTIBLE = { code: 'E_CONFLICT', message: /can be converted/ };

/**
 * Two owners, and tokens with a role made before the upgrade, on the server
 * unless said.
 *
 * @param {string} driver - The store
 * @returns {Promise<{ t: TestServices, person: string, maker: string, old:
 * (role: TokenRole, extra?: Record<string, unknown>) => Promise<{ id: string,
 * token: string }> } & AsyncDisposable>} The services, two owners and a maker
 * of retired tokens
 */
const instance = async driver => {
  const t = await createTestServices({
    driver: /** @type {any} */ (driver),
  });
  const { people, tokens } = t.services;
  const { id: person } = await people.create({
    name: 'Ana',
    roles: ['owner'],
  });
  const { id: maker } = await people.create({ name: 'Ben', roles: ['owner'] });

  return {
    t,
    person,
    maker,

    /**
     * Makes a token as an older version did, and upgrades again.
     *
     * @param {TokenRole} role - Its role
     * @param {Record<string, unknown>} [extra] - Label, scope or ttl
     * @returns {Promise<{ id: string, token: string }>} The token
     */
    async old(role, extra = {}) {
      const made = await tokens.create({
        ownerId: 'cli',
        label: 'script',
        role,
        ...extra,
      });
      await migrate(t.store);

      return made;
    },

    [Symbol.asyncDispose]: () => t.cleanup(),
  };
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - A token
 * @returns {Promise<any>} Its row
 */
const rowOf = (t, id) =>
  t.store.get('SELECT * FROM api_tokens WHERE id = ?', [id]);

for (const driver of DRIVERS) {
  describe(`converting an old role token (${driver})`, () => {
    it('keeps the secret, and stores it as a person’s on first use', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { tokens, tokenConversion } = t.services;
      const { id, token } = await i.old('admin');
      const secret = token.slice(`vsp_${id}_`.length);
      await assert.rejects(tokens.verify(token), {
        code: 'E_UNAUTHENTICATED',
        message: /an owner can convert it.*`vespiary tokens convert t_/,
      });

      const done = await tokenConversion.convert({ id, personId: person });

      assert.deepEqual(
        [done.role, done.permissions, done.person],
        ['admin', ['owner'], { id: person, name: 'Ana' }]
      );
      // What a version from before this one compares: a person's digest, which
      // is not stored yet, so it refuses the token.
      const unused = await rowOf(t, id);
      assert.equal(unused.person_id, person);
      assert.equal(unused.token_hash, digestOf(secret));
      // Nor does the next start retire it again.
      await migrate(t.store);
      const guess = await tokens.verify(`vsp_${id}_${'x'.repeat(43)}`);
      assert.equal(guess, null);

      const [first, second] = await Promise.all([
        tokens.verify(token),
        tokens.verify(token),
      ]);
      const later = await tokens.verify(token);

      for (const identity of [first, second, later]) {
        assert.deepEqual(identity?.permissions, ['owner']);
        assert.equal(identity?.person?.id, person);
        assert.equal(identity?.scope, null);
      }
      const used = await rowOf(t, id);
      assert.equal(used.token_hash, digestOf(secret, true));
      assert.equal(Number(used.plain_digest), 0);
      assert.equal(used.owner_id, null);
      const behind = await tokens.peopleBehind(id);
      assert.deepEqual(behind, [person]);
    });

    it('gives no more than the old role had, and no more than the person', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { tokenConversion, people } = t.services;
      const { id: member } = await people.create({ name: 'Mo' });
      const observer = await i.old('observer');
      const operator = await i.old('operator');
      const admin = await i.old('admin');

      for (const [id, permissions, personId] of /** @type {const} */ ([
        [observer.id, ['queue'], person],
        [operator.id, ['approve'], person],
        [operator.id, ['owner'], person],
        [admin.id, ['owner'], member],
        [operator.id, undefined, member],
      ])) {
        await assert.rejects(
          tokenConversion.convert({
            id,
            personId,
            ...(permissions && { permissions: [...permissions] }),
          }),
          { code: 'E_FORBIDDEN' }
        );
      }

      const none = await tokenConversion.convert({
        id: observer.id,
        personId: person,
      });
      const run = await tokenConversion.convert({
        id: operator.id,
        personId: person,
      });
      const less = await tokenConversion.convert({
        id: admin.id,
        personId: person,
        permissions: ['approve'],
      });

      assert.deepEqual(
        [none.permissions, run.permissions, less.permissions],
        [[], OPERATOR, ['approve']]
      );
      const reads = await t.services.tokens.verify(observer.token);
      assert.deepEqual(reads?.permissions, []);
    });

    it('converts no other token', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { tokens, tokenConversion } = t.services;
      const revoked = await i.old('admin');
      await tokens.revoke(revoked.id);
      const expired = await i.old('admin', { ttl: 1000 });
      const made = [revoked, expired];

      for (const role of /** @type {const} */ ([
        'agent',
        'orchestrator',
        'runner',
        'node',
      ])) {
        const token = await i.old(role);
        made.push(token);
      }
      for (const scope of [
        'job:j_1',
        'runner:rp_1/1',
        'node:n_1',
        'orchestrator',
        'conform:1',
        'oauth:oc_1',
      ]) {
        const token = await i.old('observer', { scope });
        made.push(token);
      }
      const own = await tokens.createFor({
        personId: person,
        label: 'phone',
        permissions: [],
      });
      made.push(own);
      const twice = await i.old('admin');
      await tokenConversion.convert({ id: twice.id, personId: person });
      made.push(twice);
      t.clock.advance(2000);

      for (const { id } of made) {
        await assert.rejects(
          tokenConversion.convert({ id, personId: person }),
          NOT_CONVERTIBLE,
          id
        );
      }
      const listed = await tokens.list();
      assert.deepEqual(
        listed.filter(token => token.convertibleTo),
        []
      );
    });

    it('ends it after 90 days unless asked, never later than before', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { tokenConversion } = t.services;
      const now = t.clock.now();

      for (const [had, asked, end] of /** @type {const} */ ([
        [undefined, undefined, now + 90 * DAY_MS],
        [undefined, null, null],
        [10 * DAY_MS, undefined, now + 10 * DAY_MS],
        [10 * DAY_MS, null, now + 10 * DAY_MS],
        [10 * DAY_MS, DAY_MS, now + DAY_MS],
        [DAY_MS, 30 * DAY_MS, now + DAY_MS],
      ])) {
        const { id } = await i.old('admin', had ? { ttl: had } : {});
        const done = await tokenConversion.convert({
          id,
          personId: person,
          ...(asked !== undefined && { ttl: asked }),
        });

        assert.equal(done.expiresAt, end, `${had} ${asked}`);
      }
    });

    it('leaves join codes and queued file drops dead', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { joinCodes, kv, tokens, tokenConversion } = t.services;
      // Made and swapped before the upgrade, while the token still worked.
      const old = await tokens.create({ label: 'script', role: 'admin' });
      const code = await joinCodes.create({
        label: 'box',
        ttl: null,
        madeWith: old.id,
      });
      const swapped = await joinCodes.swap(code.id);
      await migrate(t.store);
      const other = await joinCodes.create({ label: 'mine', ttl: null });
      await kv.set(FILES_QUEUE_NS, 'theirs', { by: { tokenId: old.id } });
      await kv.set(FILES_QUEUE_NS, 'other', { by: { tokenId: 't_other' } });

      const done = await tokenConversion.convert({
        id: old.id,
        personId: person,
      });

      assert.deepEqual([done.joinCodes, done.drops], [2, 1]);
      const left = await kv.keys(FILES_QUEUE_NS);
      assert.deepEqual(left, ['other']);

      for (const id of [code.id, String(swapped?.id)]) {
        await assert.rejects(joinCodes.bind(id, 'n_box'), {
          code: 'E_UNAUTHENTICATED',
        });
      }
      await joinCodes.bind(other.id, 'n_mine');
    });

    it('goes to nobody but the person who made it, who has its value', async () => {
      await using i = await instance(driver);
      const { t, person, maker } = i;
      const { tokens, tokenConversion } = t.services;
      const { id, token } = await i.old('admin', { ownerId: maker });
      await assert.rejects(tokens.verify(token), {
        message: /whoever made it can convert it/,
      });

      // On the dashboard, and on the server naming somebody else.
      for (const inPerson of [true, false]) {
        await assert.rejects(
          async () =>
            tokenConversion.convert({ id, personId: person, inPerson }),
          { code: 'E_FORBIDDEN', message: /Ben made this token/ }
        );
      }
      const row = await rowOf(t, id);
      assert.equal(Number(row.retired), 1);

      await tokenConversion.convert({ id, personId: maker, inPerson: true });
      const theirs = await tokens.verify(token);
      assert.equal(theirs?.person?.id, maker);
      const behind = await tokens.peopleBehind(id);
      assert.deepEqual(behind, [maker]);
    });

    it('goes to any owner when nobody recorded who made it', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { id } = await i.old('admin', { ownerId: undefined });

      const done = await t.services.tokenConversion.convert({
        id,
        personId: person,
      });

      assert.equal(done.person.id, person);
    });

    it('is not converted in person by one who is no owner any more', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { people, tokenConversion } = t.services;
      const { id } = await i.old('operator');
      await t.store.run('UPDATE people SET roles = ? WHERE id = ?', [
        '["member"]',
        person,
      ]);
      const late = { id, personId: person, permissions: [], inPerson: true };

      await assert.rejects(async () => tokenConversion.convert(late), {
        code: 'E_FORBIDDEN',
      });
      const row = await rowOf(t, id);
      assert.equal(Number(row.retired), 1);
      // The server may still give it to them, with what they may do.
      await tokenConversion.convert({ ...late, inPerson: false });
      const made = await people.get(person);
      assert.deepEqual(made.roles, ['member']);
    });

    it('lets no token approve what it queued before', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const { queue, tokenConversion } = t.services;
      const old = await i.old('admin');
      const project = await createProject(t.services);
      /**
       * @param {string} [tokenId] - The token that queues it
       * @returns {Promise<string>} The job
       */
      const work = async tokenId => {
        const job = await queue.enqueue(
          { project: project.id, title: 'work', prompt: 'x' },
          { by: 'token:script', tokenId }
        );

        return job.id;
      };
      const byToken = await work(old.id);
      const enqueued = await work();
      t.clock.advance(1000);
      await tokenConversion.convert({ id: old.id, personId: person });
      t.clock.advance(1000);
      const afterwards = await work();
      /**
       * @param {string} id - The job
       * @param {string} requester - Who put it in the queue
       * @returns {Promise<string | undefined>} Why no token may approve it
       */
      const refused = (id, requester) =>
        tokenRefusal(
          /** @type {any} */ ({ services: t.services }),
          { entries: [] },
          /** @type {any[]} */ ([{ id, requester, people: [] }]),
          `person:${person}`
        );

      const own = await refused(byToken, 'token:script');
      assert.match(String(own), /You queued this work|Nobody can tell/);
      // A branch the old token put in the queue, of a job somebody else made.
      const lane = await refused(enqueued, 'token:script');
      assert.match(String(lane), /Nobody can tell/);
      const later = await refused(afterwards, 'token:script');
      assert.equal(later, undefined);
    });

    it('does not count for a removal it asked for before', async () => {
      await using i = await instance(driver);
      const { t, person } = i;
      const old = await i.old('admin');
      const askedAt = t.clock.now();
      t.clock.advance(1000);
      await t.services.tokenConversion.convert({
        id: old.id,
        personId: person,
      });
      /**
       * @param {number} createdAt - When the removal was asked for
       * @returns {Promise<unknown>} The check of its asker
       */
      const check = createdAt =>
        assertMayStillRemove(
          /** @type {any} */ ({
            clock: t.clock,
            store: {
              all: t.store.all.bind(t.store),
              get: (/** @type {string} */ sql, /** @type {any[]} */ params) =>
                sql.includes('FROM approvals')
                  ? Promise.resolve({
                      requester_id: old.id,
                      created_at: createdAt,
                    })
                  : t.store.get(sql, params),
            },
          }),
          /** @type {any} */ ({
            jobs: { get: () => Promise.resolve({ projectId: 'p' }) },
            projects: { get: () => Promise.resolve({ id: 'p' }) },
          }),
          /** @type {any} */ ({
            id: 'a',
            detail: {
              removal: {
                id: 'j',
                base: 'main',
                key: 'k',
                terms: 't',
                head: 'h',
                review: 'r',
              },
            },
          })
        );

      await assert.rejects(check(askedAt), { code: 'E_CONFLICT' });
      await check(t.clock.now() + 1);
    });
  });
}
