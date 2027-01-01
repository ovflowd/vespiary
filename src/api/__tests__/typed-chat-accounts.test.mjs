import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const TYPED = /nobody can type in a chat account/;

/** What a token hears first, of anything that changes who the people are. */
const NO_TOKEN = /no token can change people, groups or how somebody signs in/;

/** @type {TestDaemon} */
let d;

/**
 * @param {Response} response - An answer of the API
 * @returns {Promise<{ status: number, body: any }>} Its status and JSON
 */
const answered = async response => {
  const text = await response.text();

  return { status: response.status, body: text ? JSON.parse(text) : null };
};

/**
 * @param {Record<string, string>} headers - A session's or a token's
 * @param {string} method - The method
 * @param {string} path - Under /api/v1
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const send = async (headers, method, path, body) => {
  const response = await d.httpFetch(`/api/v1${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

  return answered(response);
};

/**
 * The same as the CLI on the server sends it.
 *
 * @param {string} method - The method
 * @param {string} path - Under /api/v1
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const cli = async (method, path, body) => {
  const response = await d.adminFetch(`/api/v1${path}`, {
    method,
    ...(body !== undefined && { body }),
  });

  return answered(response);
};

/**
 * @param {string} name - A new person's name
 * @param {Record<string, unknown>} [fields] - Their other fields
 * @returns {Promise<string>} Their id
 */
const newPerson = async (name, fields = {}) => {
  const person = await d.services.people.create({ name, ...fields });

  return person.id;
};

/**
 * @param {string} name - A new person who can sign in
 * @param {'owner' | 'member'} [role] - Their role
 * @returns {Promise<{ id: string, headers: Record<string, string> }>} They
 */
const signedIn = async (name, role = 'member') => {
  const id = await newPerson(name, { roles: [role] });
  const { headers } = await signIn(d, id);

  return { id, headers };
};

/**
 * @param {string} id - The person
 * @returns {Promise<unknown>} Their chat accounts as stored
 */
const accounts = async id => {
  const person = await d.services.people.get(id);

  return person.identities;
};

for (const driver of DRIVERS) {
  describe(`chat accounts nobody may type in (${driver})`, () => {
    const resources = new AsyncDisposableStack();
    /** @type {Record<string, Record<string, string>>} */
    const callers = {};
    const ids = { olga: '', mo: '', new: '' };

    before(async () => {
      let env = {};

      if (driver === 'postgres') {
        const schema = await createTestSchema(String(PG_URL));
        resources.use(schema);
        env = { VESPIARY_STORE_URL: schema.url };
      }

      d = await startTestDaemon({ modules: routeModules(), env });
      const olga = await signedIn('Olga', 'owner');
      const mo = await signedIn('Mo');
      const { token } = await d.services.tokens.create({
        label: 'admin',
        role: 'admin',
      });
      callers.owner = olga.headers;
      callers.member = mo.headers;
      callers.token = { authorization: `Bearer ${token}` };
      Object.assign(ids, { olga: olga.id, mo: mo.id });
      ids.new = await newPerson('Newcomer', {
        identities: { whatsapp: ['4915112345678'] },
      });
    });

    after(async () => {
      await d.stop();
      await resources.disposeAsync();
    });

    for (const who of ['owner', 'token']) {
      it(`refuses a typed id to the ${who}, on every route`, async () => {
        const headers = callers[who] ?? {};
        const typed = { telegram: ['4711'] };

        for (const [method, path, body] of /** @type {const} */ ([
          ['POST', '/people', { name: `By ${who}`, identities: typed }],
          ['PATCH', `/people/${ids.mo}`, { identities: typed }],
          ['PATCH', `/people/${ids.olga}`, { identities: typed }],
        ])) {
          const answer = await send(headers, method, path, body);

          assert.equal(answer.status, 403, `${method} ${path}`);
          assert.match(
            answer.body.error.message,
            who === 'token' ? NO_TOKEN : TYPED
          );
        }

        const linked = await send(
          headers,
          'POST',
          `/people/${ids.mo}/identities`,
          { platform: 'telegram', id: '4711' }
        );

        assert.equal(linked.status, 403);
        const linkedTo = await accounts(ids.mo);
        assert.deepEqual(linkedTo, {});
        await assert.rejects(d.services.people.get(`By ${who}`), /not found/);
      });
    }

    it('keeps what is linked, in any spelling, and lets an owner remove it', async () => {
      const kept = await send(
        callers.owner ?? {},
        'PATCH',
        `/people/${ids.new}`,
        {
          description: 'Kept',
          identities: { whatsapp: ['+49 151 12345678'] },
        }
      );

      assert.equal(kept.status, 200, JSON.stringify(kept.body));
      const unchanged = await accounts(ids.new);
      assert.deepEqual(unchanged, { whatsapp: ['4915112345678'] });
      const removed = await send(
        callers.owner ?? {},
        'DELETE',
        `/people/${ids.new}/identities/whatsapp/4915112345678`
      );

      assert.equal(removed.status, 200);
      const heldNow = await accounts(ids.new);
      assert.deepEqual(heldNow, {});
    });

    it('lets no token remove one, by either route', async () => {
      const id = await newPerson(`Held ${driver}`, {
        identities: { telegram: ['31337'] },
      });
      const path = `/people/${id}`;
      const own = await d.services.tokens.createFor({
        personId: ids.olga,
        label: 'own',
        permissions: ['owner'],
      });
      const found = [];

      for (const headers of [
        callers.token ?? {},
        { authorization: `Bearer ${own.token}` },
      ]) {
        const deleted = await send(
          headers,
          'DELETE',
          `${path}/identities/telegram/31337`
        );
        const replaced = await send(headers, 'PATCH', path, {
          identities: {},
        });

        found.push(deleted.status, replaced.status);
      }

      const held = await accounts(id);
      assert.deepEqual(found, [403, 403, 403, 403]);
      assert.deepEqual(held, { telegram: ['31337'] });
      const removed = await cli('DELETE', `${path}/identities/telegram/31337`);
      assert.equal(removed.status, 200);
    });

    it('takes them from the CLI on the server', async () => {
      const added = await cli('POST', '/people', {
        name: 'Server',
        identities: { telegram: ['1'] },
      });
      const path = `/people/${added.body.id}`;
      const changed = await cli('PATCH', path, {
        identities: { telegram: ['1', '2'] },
      });
      const linked = await cli('POST', `${path}/identities`, {
        platform: 'slack',
        id: 'U1',
      });

      assert.deepEqual(
        [added.status, changed.status, linked.status],
        [201, 200, 201]
      );
    });

    it('lets nobody but its person make the code of somebody who can sign in', async () => {
      const ana = await signedIn('Ana', 'owner');
      const code = `/people/${ana.id}/link-code`;
      const found = [];

      for (const headers of [callers.owner, callers.member, callers.token]) {
        const answer = await send(headers ?? {}, 'POST', code, {});

        found.push(answer.status);
      }

      const own = await send(ana.headers, 'POST', code, {});
      const server = await cli('POST', code, {});

      assert.deepEqual(
        [...found, own.status, server.status],
        [403, 403, 403, 201, 201]
      );
    });

    it('lets anybody signed in make their own, and no other', async () => {
      const headers = callers.member ?? {};
      const found = [];

      for (const id of [ids.mo, ids.new, 'nobody']) {
        const answer = await send(
          headers,
          'POST',
          `/people/${id}/link-code`,
          {}
        );

        found.push(answer.status);
      }

      assert.deepEqual(found, [201, 403, 403]);
    });

    it('lets an owner make one for somebody who cannot sign in, until they can', async () => {
      const id = await newPerson('Kim');
      const made = await send(
        callers.owner ?? {},
        'POST',
        `/people/${id}/link-code`,
        {}
      );

      assert.equal(made.status, 201, JSON.stringify(made.body));
      await signIn(d, id);
      const redeemed = await d.services.people.redeemLinkCode(
        made.body.code,
        'telegram',
        '99'
      );

      assert.equal(redeemed, null);
      const heldAfter = await accounts(id);
      assert.deepEqual(heldAfter, {});
    });
  });
}
