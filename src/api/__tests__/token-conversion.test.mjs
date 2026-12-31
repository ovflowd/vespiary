import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { DEFAULT_CONFIRM_MINUTES } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { expectJson, signIn, startTestDaemon } from '#test/daemon.mjs';
import { call as callTool, connect } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';
import { ageSessions, withStore } from '#test/sessions.mjs';

import { cli } from '../../cli/__tests__/fixtures/cli.mjs';

/** @import { TokenRole } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
const ids = { owner: '', other: '', member: '' };

/**
 * A token with a role, as the upgrade leaves it.
 *
 * @param {TokenRole} role - Its role
 * @param {string} [ownerId] - The person who made it, else nobody is recorded
 * @returns {Promise<{ id: string, token: string }>} The token
 */
const retired = async (role, ownerId) => {
  const made = await d.services.tokens.create({
    label: 'script',
    role,
    ownerId,
  });
  await withStore(d, store =>
    store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [made.id])
  );

  return made;
};

/**
 * Converts a token from a signed-in dashboard page.
 *
 * @param {string} person - Who is signed in
 * @param {string} id - The token
 * @param {Record<string, unknown>} [body] - What the dialog sends
 * @param {number} [age] - How long ago they confirmed
 * @returns {Promise<Response>} The answer
 */
const convert = async (person, id, body = {}, age = 0) => {
  const { headers } = await signIn(d, person);

  if (age) {
    await ageSessions(d, age);
  }

  return d.httpFetch(`/api/v1/tokens/${id}/convert`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  const { people } = d.services;

  await createProject(d.services, 'alpha');
  ({ id: ids.owner } = await people.create({
    name: 'Olive',
    roles: ['owner'],
  }));
  ({ id: ids.other } = await people.create({
    name: 'Nora',
    roles: ['owner'],
  }));
  ({ id: ids.member } = await people.create({ name: 'Mo' }));
});

after(() => d.stop());

describe('POST /tokens/:id/convert', () => {
  it('takes an owner’s fresh passkey, and makes the token theirs', async () => {
    const { id, token } = await retired('admin');

    const stale = await convert(
      ids.owner,
      id,
      {},
      DEFAULT_CONFIRM_MINUTES * MINUTE_MS + 1000
    );
    const asked = await expectJson(stale, 403);
    assert.equal(asked.error.code, 'E_CONFIRM');
    assert.match(
      asked.error.message,
      /Turn the old token “script” into one that acts as you and has full access/
    );
    const refused = await d.httpFetch('/api/v1/status', { token });
    await expectJson(refused, 401);

    const answer = await convert(ids.owner, id);
    const done = await expectJson(answer, 200);
    assert.deepEqual(done.person, { id: ids.owner, name: 'Olive' });
    const works = await d.httpFetch('/api/v1/status', { token });
    await expectJson(works, 200);
    const entries = await d.services.audit.list({ action: 'token.convert' });
    const [entry, ...others] = /** @type {any[]} */ (entries);
    assert.equal(others.length, 0);
    assert.deepEqual(
      [
        entry.target,
        entry.actorPersonId,
        entry.data.role,
        entry.data.permissions,
        entry.data.personId,
      ],
      [id, ids.owner, 'admin', ['owner'], ids.owner]
    );
  });

  it('refuses everybody else', async () => {
    const { id, token } = await retired('admin');
    const { token: full } = await d.services.tokens.createFor({
      personId: ids.owner,
      label: 'desk',
      permissions: ['owner'],
    });

    const member = await convert(ids.member, id);
    await expectJson(member, 403);
    const somebody = await convert(ids.owner, id, { person: ids.other });
    await expectJson(somebody, 403);

    for (const [bearer, status] of /** @type {const} */ ([
      [full, 403],
      [token, 401],
    ])) {
      const answer = await d.httpFetch(`/api/v1/tokens/${id}/convert`, {
        method: 'POST',
        token: bearer,
      });
      await expectJson(answer, status);
    }
    const listed = await d.services.tokens.list();
    assert.equal(listed.find(item => item.id === id)?.retired, true);
  });

  it('leaves a token to the person who made it, also on the server', async () => {
    const { id, token } = await retired('admin', ids.other);
    const post = (/** @type {string} */ person) =>
      d.adminFetch(`/api/v1/tokens/${id}/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ person }),
      });

    const dashboard = await convert(ids.owner, id);
    const server = await post('Olive');

    for (const answer of [dashboard, server]) {
      const refused = await expectJson(answer, 403);
      assert.match(refused.error.message, /Nora made this token/);
    }
    const still = await d.httpFetch('/api/v1/status', { token });
    await expectJson(still, 401);

    const theirs = await convert(ids.other, id);
    const done = await expectJson(theirs, 200);
    assert.equal(done.person.id, ids.other);
  });

  it('lets the server name the person', async () => {
    const { id } = await retired('operator');

    const unsaid = await d.adminFetch(`/api/v1/tokens/${id}/convert`, {
      method: 'POST',
    });
    await expectJson(unsaid, 400);
    const answer = await d.adminFetch(`/api/v1/tokens/${id}/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ person: 'Nora', permissions: ['queue'] }),
    });
    const done = await expectJson(answer, 200);

    assert.deepEqual(
      [done.person.id, done.permissions],
      [ids.other, ['queue']]
    );
  });

  it('is `vespiary tokens convert` on the server', async () => {
    const { id, token } = await retired('operator');
    const env = { VESPIARY_SOCKET: d.socket };

    const run = await cli(
      ['tokens', 'convert', id, '--for', 'Olive', '--ttl', '30d'],
      { env }
    );

    assert.equal(run.code, 0, run.stderr);
    assert.match(
      run.stdout,
      /now acts as Olive: ask,request,queue,steer,operate, ends .*reads Olive's private chats.*Ended with it: 0 unused join code\(s\), 0 queued file drop\(s\)/s
    );
    const works = await d.httpFetch('/api/v1/status', { token });
    await expectJson(works, 200);
    const over = await cli(['tokens', 'convert', id, '--url', d.url], {
      env: { VESPIARY_TOKEN: token },
    });
    assert.notEqual(over.code, 0);
    assert.match(over.stderr, /no token can change people/);
  });

  it('gives an observer no way to write, over REST or MCP', async () => {
    const { id, token } = await retired('observer');
    const answer = await convert(ids.owner, id);
    await expectJson(answer, 200);

    const read = await d.httpFetch('/api/v1/projects', { token });
    await expectJson(read, 200);
    const write = await d.httpFetch('/api/v1/queue', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'alpha', title: 'x', prompt: 'x' }),
    });
    await expectJson(write, 403);
    const client = await connect(d.url, token);
    const queued = await callTool(client, 'queue_enqueue', {
      project: 'alpha',
      title: 'x',
      prompt: 'x',
    });
    assert.equal(queued.isError, true, JSON.stringify(queued));
    await client.close();
    const jobs = await d.services.jobs.list({});
    assert.deepEqual(jobs, []);
  });
});
