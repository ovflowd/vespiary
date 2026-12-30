import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * One write of a route: the service method it calls, and the request.
 *
 * @typedef {object} Write
 * @property {string} service The service
 * @property {string} method Its method
 * @property {string} verb The request's method
 * @property {(ids: Ids) => string} path The path under `/api/v1`
 * @property {unknown} [body] The body
 */
/** @typedef {{ olga: string, mo: string, group: string, token: string }} Ids */

/** @type {Write[]} */
const WRITES = [
  {
    service: 'people',
    method: 'create',
    verb: 'POST',
    path: () => '/people',
    body: { name: 'Nia', roles: ['owner'] },
  },
  {
    service: 'people',
    method: 'update',
    verb: 'PATCH',
    path: ({ mo }) => `/people/${mo}`,
    body: { roles: ['owner'] },
  },
  {
    service: 'people',
    method: 'remove',
    verb: 'DELETE',
    path: ({ mo }) => `/people/${mo}`,
  },
  {
    service: 'people',
    method: 'link',
    verb: 'POST',
    path: ({ olga }) => `/people/${olga}/identities`,
    body: { platform: 'telegram', id: '77' },
  },
  {
    service: 'people',
    method: 'unlink',
    verb: 'DELETE',
    path: ({ olga }) => `/people/${olga}/identities/telegram/5`,
  },
  {
    service: 'people',
    method: 'createLinkCode',
    verb: 'POST',
    path: ({ olga }) => `/people/${olga}/link-code`,
    body: {},
  },
  {
    service: 'groups',
    method: 'create',
    verb: 'POST',
    path: () => '/groups',
    body: { name: 'Late', permissions: ['ask'] },
  },
  {
    service: 'groups',
    method: 'remove',
    verb: 'DELETE',
    path: ({ group }) => `/groups/${group}`,
  },
  {
    service: 'tokens',
    method: 'createFor',
    verb: 'POST',
    path: () => '/tokens',
    body: { label: 'late', permissions: ['ask'] },
  },
  {
    service: 'tokens',
    method: 'revoke',
    verb: 'DELETE',
    path: ({ token }) => `/tokens/${token}`,
  },
  {
    service: 'webSessions',
    method: 'inviteFor',
    verb: 'POST',
    path: () => '/auth/invites',
    body: { person: 'Olga' },
  },
];

/**
 * Everything the writes could change.
 *
 * @param {TestDaemon} d - The daemon
 * @param {Ids} ids - What the writes are aimed at
 * @returns {Promise<unknown>} It
 */
const stored = async (d, { token }) => {
  const { people, groups, tokens, webSessions } = d.services;
  const everyone = await people.list();
  const allGroups = await groups.list();
  const allTokens = await tokens.list();
  const invites = await webSessions.listInvites();

  return {
    people: everyone.filter(person => !person.name.startsWith('Eve')),
    groups: allGroups,
    token: allTokens.some(({ id }) => id === token),
    tokens: allTokens.length,
    invites,
  };
};

for (const driver of DRIVERS) {
  describe(`a caller demoted while their change is on its way (${driver})`, () => {
    /** @type {TestDaemon} */
    let d;
    const resources = new AsyncDisposableStack();
    const ids = { olga: '', mo: '', group: '', token: '' };
    let callers = 0;

    before(async () => {
      let env = {};

      if (driver === 'postgres') {
        const schema = await createTestSchema(String(PG_URL));
        resources.use(schema);
        env = { VESPIARY_STORE_URL: schema.url };
      }

      d = await startTestDaemon({ modules: routeModules(), env });
      const { people, groups, tokens } = d.services;
      const olga = await people.create({ name: 'Olga', roles: ['owner'] });
      await signIn(d, olga.id);
      await people.link(olga.id, 'telegram', '5');
      const mo = await people.create({ name: 'Mo' });
      const group = await groups.create({ name: 'Idle', permissions: ['ask'] });
      const token = await tokens.create({ label: 'ci', role: 'observer' });
      Object.assign(ids, {
        olga: olga.id,
        mo: mo.id,
        group: group.id,
        token: token.id,
      });
    });

    after(async () => {
      await d.stop();
      await resources.disposeAsync();
    });

    /**
     * Adds an owner who is signed in.
     *
     * @returns {Promise<{ id: string, headers: Record<string, string> }>} They
     */
    const owner = async () => {
      const { id } = await d.services.people.create({
        name: `Eve ${++callers}`,
        roles: ['owner'],
      });
      const { headers } = await signIn(d, id);

      return { id, headers };
    };

    for (const { service, method, verb, path, body } of WRITES) {
      it(`refuses ${service}.${method}`, async t => {
        const eve = await owner();
        const target = /** @type {any} */ (d.services)[service];
        const real = target[method];
        const { update } = d.services.people;
        let was;

        t.after(() => {
          target[method] = real;
        });
        // Past every check of the request, and not yet at the write.
        target[method] = async (/** @type {any[]} */ ...args) => {
          target[method] = real;
          await update(eve.id, { roles: ['member'] });
          was = await stored(d, ids);

          return real(...args);
        };

        const response = await d.httpFetch(`/api/v1${path(ids)}`, {
          method: verb,
          headers: {
            ...eve.headers,
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        const answer = await response.text();
        const now = await stored(d, ids);

        assert.equal(response.status, 403, answer);
        assert.deepEqual(now, was);
      });
    }

    it('lets an owner give up the role themselves', async () => {
      const eve = await owner();
      const response = await d.httpFetch(`/api/v1/people/${eve.id}`, {
        method: 'PATCH',
        headers: { ...eve.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ roles: ['member'] }),
      });

      const answer = await response.text();

      assert.equal(response.status, 200, answer);
    });
  });
}
