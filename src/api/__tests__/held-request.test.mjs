import assert from 'node:assert/strict';
import { request } from 'node:http';
import { describe, it } from 'node:test';

import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Sends a request up to the last byte of its body, and waits until the caller
 * was let in.
 *
 * @param {TestContext} t - The test
 * @param {TestDaemon} d - The daemon
 * @param {[any, string]} lookup - The service and method that let the caller in
 * @param {{ method: string, path: string, headers: Record<string, string>, body: object }} call
 * - The request
 * @returns {Promise<() => Promise<number>>} Sends the rest, and resolves with
 * the answer's status
 */
const hold = async (t, d, lookup, { method, path, headers, body }) => {
  const [service, name] = lookup;
  const read = t.mock.method(service, name);
  const payload = JSON.stringify(body);
  const sent = request(`${d.url}/api/v1${path}`, {
    method,
    headers: {
      ...headers,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    },
  });
  const answered = new Promise((resolve, reject) => {
    sent.on('error', reject);
    sent.on('response', response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
  });
  sent.write(payload.slice(0, -1));
  await waitUntil(() => read.mock.callCount() > 0);
  await read.mock.calls[0].result;
  read.mock.restore();

  return async () => {
    sent.end(payload.slice(-1));
    const status = await answered;

    return status;
  };
};

/**
 * A daemon with an owner who stays and one whose rights the test changes.
 *
 * @returns {Promise<{ d: TestDaemon, olga: { id: string }, eve: { id: string }, headers: Record<string, string> }>}
 * The daemon, both owners and the second one's session headers
 */
const start = async () => {
  const d = await startTestDaemon({ modules: routeModules() });
  const olga = await d.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  });
  await signIn(d, olga.id);
  const eve = await d.services.people.create({
    name: 'Eve',
    roles: ['owner'],
  });
  const { headers } = await signIn(d, eve.id);

  return { d, olga, eve, headers };
};

describe('a change whose body arrives after the caller lost access', () => {
  it('is refused to an owner who was demoted meanwhile', async t => {
    const { d, olga, eve, headers } = await start();
    await using _ = d;
    const session = /** @type {[any, string]} */ ([
      d.services.webSessions,
      'verify',
    ]);
    const promote = await hold(t, d, session, {
      method: 'PATCH',
      path: `/people/${eve.id}`,
      headers,
      body: { roles: ['owner'] },
    });
    const code = await hold(t, d, session, {
      method: 'POST',
      path: `/people/${olga.id}/link-code`,
      headers,
      body: {},
    });
    await d.services.people.update(eve.id, { roles: ['observer'] });

    const promoted = await promote();
    const coded = await code();

    assert.equal(promoted, 403);
    assert.equal(coded, 403);
    const after = await d.services.people.get(eve.id);
    assert.deepEqual(after.roles, ['observer']);
  });

  it('is refused to a person who was removed meanwhile', async t => {
    const { d, eve, headers } = await start();
    await using _ = d;
    const add = await hold(t, d, [d.services.webSessions, 'verify'], {
      method: 'POST',
      path: '/people',
      headers,
      body: { name: 'Mallory' },
    });
    await d.services.people.remove(eve.id);

    const added = await add();

    assert.equal(added, 403);
    const people = await d.services.people.list();
    assert.deepEqual(
      people.map(person => person.name),
      ['Olga']
    );
  });

  it('is refused to a token that was revoked meanwhile', async t => {
    const { d, olga } = await start();
    await using _ = d;
    const { id, token } = await d.services.tokens.create({
      label: 'script',
      role: 'admin',
      ownerId: olga.id,
    });
    const change = await hold(t, d, [d.services.tokens, 'verify'], {
      method: 'PATCH',
      path: `/people/${olga.id}`,
      headers: { authorization: `Bearer ${token}` },
      body: { description: 'changed' },
    });
    await d.services.tokens.revoke(id);

    const status = await change();

    assert.equal(status, 403);
  });

  it('goes through while the caller keeps their access', async t => {
    const { d, headers } = await start();
    await using _ = d;
    const add = await hold(t, d, [d.services.webSessions, 'verify'], {
      method: 'POST',
      path: '/people',
      headers,
      body: { name: 'Mallory' },
    });

    const added = await add();

    assert.equal(added, 201);
  });
});
