/** @import { TestDaemon } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

const ORIGIN = 'https://hive.example';

describe('choosing what a project checks over HTTP', () => {
  /** @type {TestDaemon} */
  let d;
  let project = '';
  let personId = '';
  /** @type {Record<string,string>} */
  let reader;
  let sessions = 0;

  before(async () => {
    d = await startTestDaemon({ modules: routeModules() });
    await d.services.settings.update('dashboard', { origins: [ORIGIN] });
    ({ id: personId } = await d.services.people.create({
      name: 'Olga',
      roles: ['owner'],
    }));
    const { token } = await d.services.tokens.create({
      label: 'reads',
      role: 'observer',
    });
    reader = { authorization: `Bearer ${token}` };
    ({ id: project } = await d.services.projects.create({
      name: 'site',
      sourceKind: 'git',
      source: 'https://example.test/o/site.git',
    }));
    await d.services.projects.update(project, {
      providerOverrides: {
        spawn: { requireApproval: true },
        mergeQueue: { checks: [['npm', 'test']] },
      },
    });
  });
  after(() => d.stop());

  /** @returns {Promise<Record<string,string>>} An owner who just signed in */
  const signIn = async () => {
    const { headers } = await testSession(d.services, {
      credentialId: `cred-${++sessions}`,
      personId,
      userLabel: 'Laptop',
    });
    return { ...headers, origin: ORIGIN };
  };

  /** @param {Record<string,string>} headers - Who asks
   * @param {unknown} [body] - A choice, none to read
   * @returns {Promise<{status:number,body:any}>} The answer */
  const send = async (headers, body) => {
    const response = await d.daemon.server.app.inject({
      url: `/api/v1/projects/${project}/check-steps`,
      ...(body === undefined
        ? { method: 'GET', headers }
        : {
            method: 'PUT',
            headers: { ...headers, 'content-type': 'application/json' },
            payload: JSON.stringify(body),
          }),
    });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };

  it('shows it to readers, and changes it for a confirmed owner', async () => {
    const first = await send(reader);
    assert.equal(first.status, 200);
    assert.equal(first.body.mode, 'everything');
    assert.equal(first.body.chosen, false);

    const refused = await send(reader, { mode: 'needed' });
    assert.equal(refused.status, 403);

    const owner = await signIn();
    await ageSessions(d, 60 * 60_000);
    const stale = await send(owner, { mode: 'needed' });
    assert.equal(stale.body.error.code, 'E_CONFIRM');
    const unchanged = await d.services.projects.get(project);
    assert.equal(unchanged.providerOverrides.checkSteps, undefined);

    const fresh = await signIn();
    const saved = await send(fresh, { mode: 'needed' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.mode, 'needed');
    const stored = await d.services.projects.get(project);
    assert.deepEqual(stored.providerOverrides.spawn, {
      requireApproval: true,
    });

    const off = await send(fresh, { mode: 'everything' });
    assert.equal(off.body.mode, 'everything');
    assert.equal(off.body.chosen, true);
  });

  it('refuses a manager of the project who is no owner', async () => {
    const mia = await d.services.people.create({
      name: 'Mia',
      groups: [{ group: 'admin', projects: [project] }],
    });
    const { headers } = await testSession(d.services, {
      credentialId: `cred-${++sessions}`,
      personId: mia.id,
      userLabel: 'Laptop',
    });
    const manager = { ...headers, origin: ORIGIN };
    const { providerOverrides } = await d.services.projects.get(project);
    await d.services.projects.update(project, {
      providerOverrides: {
        ...providerOverrides,
        checkSteps: {
          steps: [
            { name: 'test', command: ['npm', 'test'], run: 'when-it-matters' },
          ],
        },
      },
    });
    const held = await d.services.projects.get(project);
    const shown = await send(manager);
    assert.equal(shown.status, 200);
    const { id } = shown.body.steps[0];

    for (const choice of [{ mode: 'everything' }, { alone: { [id]: true } }]) {
      const refused = await send(manager, choice);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
    }
    const stored = await d.services.projects.get(project);
    assert.deepEqual(stored.providerOverrides, held.providerOverrides);
  });

  it('refuses a choice it does not know', async () => {
    const owner = await signIn();
    const { status } = await send(owner, { mode: 'nothing' });
    assert.equal(status, 400);
  });
});
