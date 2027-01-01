/** @import { TestDaemon } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { localItem } from '#services/check-results.mjs';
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

  it('takes the answer to a question from a person only', async () => {
    const id = localItem(['npm', 'test']);
    await d.services.projects.update(project, {
      providerOverrides: { mergeQueue: { checks: [['npm', 'test']] } },
    });
    const path = `/api/v1/projects/${project}/check-steps/answer`;
    /** @param {Record<string,string>} headers - Who asks
     * @param {boolean} leaveOut - The answer
     * @returns {Promise<any>} The response */
    const answer = (headers, leaveOut) =>
      d.daemon.server.app.inject({
        url: path,
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: JSON.stringify({ check: id, leaveOut }),
      });
    const { token } = await d.services.tokens.create({
      label: 'full',
      role: 'admin',
    });
    const agent = await answer({ authorization: `Bearer ${token}` }, true);
    assert.equal(agent.statusCode, 403, agent.body);
    const owner = await signIn();
    const none = await answer(owner, false);
    assert.equal(none.statusCode, 409, none.body);

    // A question as the queue leaves it: asked, with ten right trials.
    await d.services.projects.update(project, {
      providerOverrides: {
        mergeQueue: {
          checks: [
            ['npm', 'test'],
            ['npm', 'run', 'lint'],
          ],
        },
        land: { enabled: true, approvalMode: 'per-entry' },
      },
    });
    await d.services.kv.set('checks.asked', project, { [id]: { ms: 60_000 } });
    for (let i = 0; i < 10; i++) {
      await d.services.checkHistory.notePlan(project, {
        entry: `w${i}`,
        sha: String(i),
        branch: 'main',
        folder: '',
        left: [
          {
            name: 'npm test',
            items: [id],
            run: ['npm', 'test'],
            estimated: true,
            trial: true,
            end: 'held',
          },
        ],
      });
    }
    await ageSessions(d, 60 * 60_000);
    const stale = await answer(owner, true);
    assert.equal(JSON.parse(stale.body).error.code, 'E_CONFIRM', stale.body);

    const signed = await signIn();
    const said = await answer(signed, true);
    assert.equal(said.statusCode, 200, said.body);
    assert.deepEqual(JSON.parse(said.body).suggested, []);
    const { providerOverrides } = await d.services.projects.get(project);
    const [step] = /** @type {any} */ (providerOverrides.checkSteps).steps;
    assert.deepEqual(
      [step.command, step.run, step.skipAlone],
      [['npm', 'test'], 'when-it-matters', false]
    );
  });

  it('remembers a choice of always for a check the list does not name', async () => {
    const command = ['npm', 'run', 'build'];
    const id = localItem(command);
    await d.services.projects.update(project, {
      providerOverrides: { mergeQueue: { checks: [command] } },
    });
    await d.services.kv.set('checks.asked', project, { [id]: { ms: 60_000 } });
    await d.services.eventsLog.append('alert', {
      subject: { kind: 'project', id: project },
      data: {
        level: 'warn',
        kind: 'checks.suggest',
        projectId: project,
        check: id,
        text: 'Can it be skipped?',
      },
    });
    const owner = await signIn();
    const said = await send(owner, { runs: { [id]: 'always' } });
    assert.equal(said.status, 200, JSON.stringify(said.body));
    const asked = await d.services.kv.get('checks.asked', project);
    assert.equal(/** @type {any} */ (asked)[id].no, true);
    const open = await d.services.eventsLog.hasOpenAlert({
      kind: 'checks.suggest',
      projectId: project,
    });
    assert.equal(open, false);
  });
});
