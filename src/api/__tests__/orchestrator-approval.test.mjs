import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { applySeed } from '#config/seed.mjs';
import { SWITCH_NAMESPACE } from '#services/orchestrator-switch.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { exportSeed } from '../../cli/settings-export.mjs';
import { testSession } from '../auth/__tests__/session-case.mjs';
import { confirmLoosening } from '../routes/landing-confirm.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const ORIGIN = 'https://hive.example';

/** @type {TestDaemon} */
let d;
/** @type {Record<string,string>} */
let token;
let project = '';
let personId = '';
let host = 0;
let sessions = 0;

/**
 * @param {Record<string, string>} headers - Who asks
 * @param {'GET'|'PATCH'|'PUT'|'POST'|'DELETE'} method - How
 * @param {string} url - Where
 * @param {unknown} [body] - What
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const send = async (headers, method, url, body) => {
  const response = await d.daemon.server.app.inject({
    method,
    url,
    remoteAddress: `198.51.100.${++host % 250}`,
    ...(body === undefined
      ? { headers }
      : {
          headers: { ...headers, 'content-type': 'application/json' },
          payload: JSON.stringify(body),
        }),
  });
  return {
    status: response.statusCode,
    body: response.body ? JSON.parse(response.body) : undefined,
  };
};

/** @param {string} [id] - Whose
 * @returns {Promise<Record<string,string>>} Headers of a session just signed in */
const signIn = async (id = personId) => {
  const { headers } = await testSession(d.services, {
    credentialId: `cred-${++sessions}`,
    personId: id,
    userLabel: 'Laptop',
  });
  return { ...headers, origin: ORIGIN };
};

/** @param {Record<string,string>} headers - Who
 * @param {boolean|null} on - The project's own value
 * @returns {Promise<{ status: number, body: any }>} The answer */
const set = (headers, on) =>
  send(headers, 'PUT', `/api/v1/projects/${project}/orchestrator-approval`, {
    on,
  });

/** @returns {Promise<unknown>} What the project page reads */
const shown = async () => {
  const one = await send(token, 'GET', `/api/v1/projects/${project}`);
  const all = await send(token, 'GET', '/api/v1/projects');
  const listed = all.body.projects.find(
    (/** @type {{id:string}} */ item) => item.id === project
  );
  assert.deepEqual(listed.orchestratorApproval, one.body.orchestratorApproval);
  return one.body.orchestratorApproval;
};

/** @param {boolean} orchestratorApproves - The default for all projects
 * @returns {Promise<unknown>} Once set as an owner would */
const defaults = orchestratorApproves =>
  d.services.settings.update(
    'landing',
    { orchestratorApproves },
    { confirmLoosening: async () => {} }
  );

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  ({ id: personId } = await d.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  }));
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

describe('who may let the orchestrator approve', () => {
  it('is off by default', async () => {
    const landing = await d.services.settings.get('landing');
    assert.equal(landing.orchestratorApproves, false);
    const view = await shown();
    assert.deepEqual(view, { own: null, allowed: false });
  });

  it('refuses a token, a setting and an import', async () => {
    const onProject = await set(token, true);
    assert.equal(onProject.status, 403, JSON.stringify(onProject.body));
    const byDefault = await send(token, 'PATCH', '/api/v1/settings/landing', {
      orchestratorApproves: true,
    });
    assert.equal(byDefault.status, 403, JSON.stringify(byDefault.body));
    const seed = { projects: [], people: [], accounts: [] };
    await assert.rejects(
      applySeed({
        services: d.services,
        seed: {
          ...seed,
          settings: { landing: { orchestratorApproves: true } },
        },
        force: true,
      }),
      { code: 'E_FORBIDDEN' }
    );
    await assert.rejects(
      applySeed({
        services: d.services,
        seed: {
          ...seed,
          settings: {},
          projects: [{ name: 'site', orchestratorApproves: true }],
        },
        force: true,
      }),
      { code: 'E_INVALID' }
    );
    const view = await shown();
    assert.deepEqual(view, { own: null, allowed: false });
  });

  it('asks an owner for a passkey to turn it on, and audits it', async () => {
    const stale = await signIn();
    await ageSessions(d, 11 * 60_000);
    const asked = await set(stale, true);
    assert.equal(asked.body.error?.code, 'E_CONFIRM', String(asked.status));
    assert.equal(asked.body.error.details.line, 'landing');
    const fresh = await signIn();
    const confirmed = await set(fresh, true);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.deepEqual(confirmed.body.orchestratorApproval, {
      own: true,
      allowed: true,
    });
    const [logged] = await d.services.audit.list({
      action: 'project.orchestrator-approval',
      limit: 1,
    });
    assert.equal(logged.target, project);
    assert.deepEqual(logged.data, { on: true });
  });

  it('lets whoever may change the project turn it off', async () => {
    const off = await set(token, false);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const view = await shown();
    assert.deepEqual(view, { own: false, allowed: false });
  });

  it('judges a return to the default by what it then is', async () => {
    await defaults(true);
    const refused = await set(token, null);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    await defaults(false);
    // Its "off" holds also for when the default is turned on later.
    const kept = await set(token, null);
    assert.equal(kept.status, 403, JSON.stringify(kept.body));
    const fresh = await signIn();
    const cleared = await set(fresh, null);
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    const view = await shown();
    assert.deepEqual(view, { own: null, allowed: false });
  });

  it('refuses a token an "on" of its own, also where the default is on', async () => {
    await defaults(true);
    const pinned = await set(token, true);
    assert.equal(pinned.status, 403, JSON.stringify(pinned.body));
    await defaults(false);
  });

  it('does not let a project turned off be shed or gone around', async () => {
    const source = 'https://git.example.test/a/shared.git';
    const { id } = await d.services.projects.create({
      name: 'guarded',
      sourceKind: 'git',
      source,
    });
    await d.services.projects.setOrchestratorApproval(id, { on: false });
    await defaults(true);

    const beside = await send(token, 'POST', '/api/v1/projects', {
      name: 'beside',
      sourceKind: 'git',
      source,
    });
    assert.equal(beside.status, 403, JSON.stringify(beside.body));
    const removed = await send(token, 'DELETE', `/api/v1/projects/${id}`);
    assert.equal(removed.status, 403, JSON.stringify(removed.body));

    await defaults(false);
    const gone = await send(token, 'DELETE', `/api/v1/projects/${id}`);
    assert.ok(gone.status < 300, JSON.stringify(gone.body));
    const left = await d.services.kv.get(SWITCH_NAMESPACE, id);
    assert.equal(left, undefined);
  });

  it('takes a value it cannot read as off', async () => {
    await defaults(true);
    for (const stored of [{ on: 'yes' }, {}, true]) {
      await d.services.kv.set(SWITCH_NAMESPACE, project, stored);
      const view = await shown();
      assert.deepEqual(
        view,
        { own: false, allowed: false },
        JSON.stringify(stored)
      );
    }
    await d.services.kv.delete(SWITCH_NAMESPACE, project);
    await defaults(false);
  });

  it('says that waiting work lands at once, where it can', async () => {
    const asked = confirmLoosening(
      /** @type {any} */ ({ clock: Date, services: {} }),
      /** @type {any} */ ({ via: 'web', role: 'admin' })
    );
    for (const [minApprovals, sentence] of /** @type {const} */ ([
      [1, 'Set it. Waiting jobs that qualify will land at once'],
      [2, 'Set it'],
    ])) {
      await assert.rejects(
        asked(
          /** @type {any} */ ({
            before: { minApprovals, orchestratorApproves: false },
            after: { minApprovals, orchestratorApproves: true },
            project: null,
            sentence: 'Set it',
          })
        ),
        { code: 'E_CONFIRM', message: sentence }
      );
    }
  });

  it('keeps a project turned off in an exported configuration', async () => {
    const { id } = await d.services.projects.create({
      name: 'app',
      sourceKind: 'git',
      source: 'https://git.example.test/a/app.git',
    });
    await d.services.projects.setOrchestratorApproval(id, { on: false });
    const client = /** @type {any} */ ({
      get: async (/** @type {string} */ path) => {
        const answer = await send(token, 'GET', `/api/v1${path}`);
        return answer.body;
      },
    });
    const { projects } = await exportSeed(client, {});
    const exported = /** @type {Record<string,unknown>[]} */ (projects).find(
      item => item.name === 'app'
    );
    assert.equal(exported?.orchestratorApproves, false);

    await defaults(true);
    await applySeed({
      services: d.services,
      seed: {
        settings: {},
        projects: [
          {
            ...exported,
            name: 'fresh',
            source: 'https://git.example.test/a/fresh.git',
          },
        ],
        people: [],
        accounts: [],
      },
    });
    const fresh = await d.services.projects.find('fresh');
    assert.ok(fresh);
    const views = await d.services.projects.orchestratorApprovals([fresh.id]);
    assert.deepEqual(views.get(fresh.id), { own: false, allowed: false });
    await defaults(false);
  });
});
