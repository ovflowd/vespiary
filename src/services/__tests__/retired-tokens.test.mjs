import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { requesterAllowed } from '#cluster/files/requester.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TokenRole } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

const BEFORE = MIGRATIONS.filter(({ id }) => id < '107');
const REFUSED = {
  code: 'E_UNAUTHENTICATED',
  message:
    /no longer works since Vespiary 0\.3\.0: .*make a new one, with `vespiary tokens create/,
};

/** @type {[TokenRole, string | null][]} Made by hand with a role */
const RETIRED = [
  ['admin', null],
  ['operator', null],
  ['observer', null],
  ['orchestrator', null],
  ['agent', null],
  ['runner', null],
  ['admin', 'grafana'],
  ['admin', 'job:j_1'],
  ['observer', 'node:n_1'],
  ['orchestrator', 'mine'],
];

/** @type {[TokenRole, string | null][]} Of machines and of Vespiary's own */
const KEPT = [
  ['node', null],
  ['node', 'node:n_1'],
  ['agent', 'job:j_1'],
  ['orchestrator', 'orchestrator'],
  ['orchestrator', 'orchestrator:night'],
  ['runner', 'runner:rp_1/1'],
  ['observer', 'conform:0a1b2c3d'],
  ['operator', 'oauth:oc_1'],
];

/**
 * Makes a token of each kind.
 *
 * @param {TestServices} t - The services
 * @param {[TokenRole, string | null][]} kinds - Roles and scopes
 * @returns {Promise<{ id: string, token: string }[]>} The tokens
 */
const makeAll = async ({ services }, kinds) => {
  const made = [];

  for (const [role, scope] of kinds) {
    const token = await services.tokens.create({ label: role, role, scope });
    made.push(token);
  }

  return made;
};

/**
 * An installation with tokens from before the upgrade, then upgraded.
 *
 * @param {TestServices} t - The services over an unmigrated store
 * @returns {Promise<Record<'retired' | 'kept', { id: string, token: string }[]>>}
 * The tokens made before
 */
const upgrade = async t => {
  await migrate(t.store, { migrations: BEFORE });
  const retired = await makeAll(t, RETIRED);
  const kept = await makeAll(t, KEPT);
  const person = await t.services.people.create({
    name: 'Ana',
    roles: ['owner'],
  });
  const own = await t.services.tokens.createFor({
    personId: person.id,
    label: 'phone',
    permissions: ['owner'],
  });
  await migrate(t.store);

  return { retired, kept: [...kept, own] };
};

for (const driver of DRIVERS) {
  describe(`role tokens after the upgrade to 0.3.0 (${driver})`, () => {
    it('refuses those made by hand, and says to make a new one', async () => {
      await using t = await createTestServices({ driver, migrate: false });
      const { retired } = await upgrade(t);

      for (const [index, { id, token }] of retired.entries()) {
        const label = String(RETIRED[index]);
        await assert.rejects(t.services.tokens.verify(token), REFUSED, label);
        const live = await t.services.tokens.lookup(id);
        assert.equal(live, null, label);
      }
    });

    it('keeps those of people, machines and Vespiary itself', async () => {
      await using t = await createTestServices({ driver, migrate: false });
      const { kept } = await upgrade(t);

      for (const { id, token } of kept) {
        const verified = await t.services.tokens.verify(token);
        assert.equal(verified?.id, id);
      }
      const listed = await t.services.tokens.list();
      assert.deepEqual(
        listed.flatMap(({ id, retired }) => (retired ? [id] : [])).toSorted(),
        listed
          .filter(({ id }) => !kept.some(token => token.id === id))
          .map(({ id }) => id)
          .toSorted()
      );
      assert.equal(listed.length, RETIRED.length + KEPT.length + 1);
    });

    it('tells only its holder why, and nothing once revoked', async () => {
      await using t = await createTestServices({ driver, migrate: false });
      const {
        retired: [old],
      } = await upgrade(t);
      assert.ok(old);

      const guess = `vsp_${old.id}_${'x'.repeat(43)}`;
      const guessed = await t.services.tokens.verify(guess);
      assert.equal(guessed, null);
      await t.services.tokens.revoke(old.id);
      const revoked = await t.services.tokens.verify(old.token);
      assert.equal(revoked, null);
    });

    it('also retires those an older version makes later, at the next start', async () => {
      await using t = await createTestServices({ driver, migrate: false });
      const { kept } = await upgrade(t);
      // An older version's row says nothing about `retired`, as this one.
      const late = await makeAll(t, RETIRED);
      await migrate(t.store);

      for (const [index, { token }] of late.entries()) {
        const label = String(RETIRED[index]);
        await assert.rejects(t.services.tokens.verify(token), REFUSED, label);
      }

      for (const { id, token } of kept) {
        const verified = await t.services.tokens.verify(token);
        assert.equal(verified?.id, id);
      }
    });

    it('ends what they left waiting: file drops and join codes', async () => {
      await using t = await createTestServices({ driver, migrate: false });
      await migrate(t.store, { migrations: BEFORE });
      const old = await t.services.tokens.create({
        label: 'script',
        role: 'admin',
        scope: 'grafana',
      });
      const code = await t.services.joinCodes.create({
        label: 'box',
        ttl: null,
        madeWith: old.id,
      });
      await migrate(t.store);

      const allowed = await requesterAllowed(
        { services: t.services, clock: t.clock },
        {
          actor: 'token:script',
          via: 'token',
          tokenId: old.id,
          scope: 'grafana',
        }
      );
      assert.equal(allowed, false);
      await assert.rejects(t.services.joinCodes.bind(code.id, 'n_box'), {
        code: 'E_UNAUTHENTICATED',
        message: /revoked or no longer works/,
      });
    });
  });
}
