import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { applySeed } from '#config/seed.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const ORIGIN = 'https://hive.example';
const LOOSER = { countOwnApprovals: true };
const STRICTER = { countOwnApprovals: false };

/** @type {TestDaemon} */
let d;
/** @type {Record<string,string>} */
let owner;
/** @type {Record<string,string>} */
let token;
let project = '';
let host = 0;

/**
 * @param {Record<string, string>} headers - Who asks
 * @param {'GET'|'PATCH'|'PUT'|'POST'} method - How
 * @param {string} url - Where
 * @param {unknown} body - What
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const send = async (headers, method, url, body) => {
  const response = await d.daemon.server.app.inject({
    method,
    url,
    remoteAddress: `198.51.100.${++host % 250}`,
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });

  return { status: response.statusCode, body: JSON.parse(response.body) };
};

const rule = () => d.services.settings.get('landing');

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  await d.services.settings.update('landing', STRICTER);
  const { id } = await d.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  });
  const { cookie } = await testSession(d.services, {
    credentialId: 'cred-olga',
    personId: id,
    userLabel: 'Laptop',
  });
  owner = { cookie, origin: ORIGIN };
  const created = await d.services.tokens.create({
    label: 'ci',
    role: 'admin',
  });
  token = { authorization: `Bearer ${created.token}` };
  ({ id: project } = await d.services.projects.create({
    name: 'site',
    sourceKind: 'path',
    source: '/srv/site',
  }));
});

after(() => d.stop());

describe('who may loosen the landing approval rule', () => {
  const writes = /** @type {const} */ ([
    ['PATCH', '/api/v1/settings', { landing: LOOSER }],
    ['PATCH', '/api/v1/settings/landing', LOOSER],
    ['PUT', '/api/v1/settings/landing', LOOSER],
  ]);

  it('refuses a token on every route, and lets it tighten', async () => {
    for (const [method, url, body] of writes) {
      const refused = await send(token, method, url, body);
      assert.equal(refused.status, 403, `${method} ${url}`);
    }
    const onProject = await send(
      token,
      'PATCH',
      `/api/v1/projects/${project}`,
      { providerOverrides: { rules: LOOSER } }
    );
    assert.equal(onProject.status, 403, JSON.stringify(onProject.body));
    const created = await send(token, 'POST', '/api/v1/projects', {
      name: 'loose',
      sourceKind: 'git',
      source: 'https://git.example.test/a/b.git',
      providerOverrides: { rules: LOOSER },
    });
    assert.equal(created.status, 403, JSON.stringify(created.body));
    const stored = await rule();
    assert.equal(stored.countOwnApprovals, false);
    const tightened = await send(
      token,
      'PATCH',
      '/api/v1/settings/landing',
      STRICTER
    );
    assert.equal(tightened.status, 200, JSON.stringify(tightened.body));
  });

  it('refuses a configuration import', async () => {
    await assert.rejects(
      applySeed({
        services: d.services,
        seed: {
          settings: { landing: LOOSER },
          projects: [],
          people: [],
          accounts: [],
        },
        force: true,
      }),
      { code: 'E_FORBIDDEN' }
    );
  });

  it('asks an owner for a passkey confirmation, and keeps what it was', async () => {
    await ageSessions(d, 11 * 60_000);
    const asked = await send(
      owner,
      'PATCH',
      '/api/v1/settings/landing',
      LOOSER
    );
    assert.equal(asked.body.error.code, 'E_CONFIRM');
    assert.equal(asked.body.error.details.line, 'landing');
    const unchanged = await rule();
    assert.equal(unchanged.countOwnApprovals, false);
    const [{ id: personId }] = await d.services.people.list();
    const { cookie } = await testSession(d.services, {
      credentialId: 'cred-olga-2',
      personId,
      userLabel: 'Desk',
    });
    const confirmed = await send(
      { cookie, origin: ORIGIN },
      'PATCH',
      '/api/v1/settings/landing',
      LOOSER
    );
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const [logged] = await d.services.audit.list({
      action: 'settings.update',
      limit: 1,
    });
    assert.deepEqual(logged.data.landingBefore, {
      minApprovals: 1,
      countOwnApprovals: false,
    });
  });

  it('asks for a passkey for a project value a later default would not reach', async () => {
    const { id: personId } = await d.services.people.create({
      name: 'Bea',
      roles: ['owner'],
    });
    await testSession(d.services, {
      credentialId: 'cred-bea',
      personId,
      userLabel: 'Phone',
    });
    await ageSessions(d, 11 * 60_000);
    const asked = await send(owner, 'PATCH', `/api/v1/projects/${project}`, {
      providerOverrides: { rules: { minApprovals: 2 } },
    });
    assert.equal(asked.body.error?.code, 'E_CONFIRM', asked.body.name);
    assert.equal(asked.body.error.details.line, 'landing');
  });

  it('takes back a rejection only with a confirmed passkey', async () => {
    const command = { action: 'withdraw-rejection', id: project };
    const byToken = await send(token, 'POST', '/api/v1/merge-queue', command);
    assert.equal(byToken.status, 403, JSON.stringify(byToken.body));
    await ageSessions(d, 11 * 60_000);
    const stale = await send(owner, 'POST', '/api/v1/merge-queue', command);
    assert.equal(stale.body.error.code, 'E_CONFIRM', stale.body.error.message);
  });
});
