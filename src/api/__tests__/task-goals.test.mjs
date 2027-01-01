import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { openStore } from '#store/index.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

const PATH = '/api/v1/tasks/goals';
const ORIGIN = 'https://dashboard.example';

/** @type {TestDaemon} */
let d;
/** @type {Project} */
let alpha;
/** @type {Project} */
let bravo;
/** @type {Record<string, Record<string, string>>} */
const headers = {};

/**
 * @param {string} name - Their name, under which their headers are kept
 * @param {Record<string, unknown>} rights - Their roles or groups
 */
const signIn = async (name, rights) => {
  const person = await d.services.people.create({ name, ...rights });
  await d.services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: `${name}'s laptop`,
    personId: person.id,
    publicKey: new Uint8Array([1]),
  });
  const { sessionId } = await d.services.webSessions.create({
    credentialId: `cred-${name}`,
    ttlMs: 3_600_000,
  });
  headers[name] = { ...webHeaders(d.services, sessionId), origin: ORIGIN };
};

/**
 * @param {string} name - A person, signed in on the dashboard
 * @param {string} group - What they may do in alpha
 * @returns {Promise<void>}
 */
const member = (name, group) =>
  signIn(name, { groups: [{ group, projects: [alpha.id] }] });

/**
 * @param {string} who - A person or token name, or `cli` for the socket
 * @param {string} method - The method
 * @param {string} path - Below the list of goals
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<Response>} The answer
 */
const call = (who, method, path, body) => {
  const init = {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  };

  if (who === 'cli') {
    return d.adminFetch(`${PATH}${path}`, init);
  }

  return d.httpFetch(`${PATH}${path}`, {
    ...init,
    headers: {
      ...headers[who],
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
  });
};

/**
 * @param {string} who - Who writes it
 * @param {string} [project] - Where
 * @returns {Promise<any>} A new goal with one task
 */
const written = async (who, project = 'alpha') => {
  const response = await call(who, 'POST', '', {
    project,
    title: `Site of ${who} in ${project}`,
    body: 'Words of the goal.',
  });
  const { goal } = await expectJson(response, 201);
  const task = await d.adminFetch('/api/v1/tasks/planned', {
    method: 'POST',
    body: JSON.stringify({
      project,
      title: `Page of ${who}`,
      goal: goal.id,
    }),
  });
  await expectJson(task, 201);

  return goal;
};

/**
 * @param {string} who - Who reads
 * @param {string} id - A goal
 * @returns {Promise<any>} What its Start shows them
 */
const preview = async (who, id) => {
  const response = await call(who, 'GET', `/${id}/start`);
  const body = await expectJson(response, 200);

  return body.preview;
};

before(async () => {
  d = await startTestDaemon();
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });
  [alpha, bravo] = await Promise.all(
    ['alpha', 'bravo'].map(name =>
      d.services.projects.create({
        name,
        sourceKind: 'git',
        source: `https://github.com/acme/${name}.git`,
        defaultBranch: 'main',
        pushBranches: true,
        providerOverrides: { mergeQueue: { enabled: true } },
      })
    )
  );
  await member('asker', 'read');
  await member('requester', 'triage');
  await member('steerer', 'write');

  for (const role of /** @type {const} */ ([
    'admin',
    'operator',
    'orchestrator',
    'observer',
  ])) {
    const { token } = await d.services.tokens.create({ label: role, role });
    headers[role] = { authorization: `Bearer ${token}` };
  }
});

after(() => d.stop());

describe('goals over the API', () => {
  it('takes a person who may post requests to write one', async () => {
    const body = { project: 'alpha', title: 'Refused' };

    for (const who of [
      'asker',
      'admin',
      'operator',
      'orchestrator',
      'observer',
    ]) {
      const response = await call(who, 'POST', '', body);
      assert.equal(response.status, 403, who);
    }

    const elsewhere = await call('requester', 'POST', '', {
      ...body,
      project: 'bravo',
    });
    assert.equal(elsewhere.status, 404);
  });

  it('is started and paused only by a person who may steer', async () => {
    const goal = await written('requester');
    const { plan } = await preview('steerer', goal.id);

    for (const who of ['asker', 'requester', 'admin', 'orchestrator']) {
      const read = await call(who, 'GET', `/${goal.id}/start`);
      const start = await call(who, 'POST', `/${goal.id}/start`, { plan });
      const pause = await call(who, 'POST', `/${goal.id}/pause`);
      assert.deepEqual(
        [read.status, start.status, pause.status],
        [403, 403, 403],
        who
      );
    }

    const stale = await call('steerer', 'POST', `/${goal.id}/start`, {
      plan: 'stale',
    });
    const started = await call('steerer', 'POST', `/${goal.id}/start`, {
      plan,
    });
    const running = await expectJson(started, 200);
    const paused = await call('steerer', 'POST', `/${goal.id}/pause`);
    const stopped = await expectJson(paused, 200);
    const removed = await call('requester', 'DELETE', `/${goal.id}`);

    assert.equal(stale.status, 409);
    assert.equal(running.goal.stage, 'open');
    assert.equal(stopped.goal.stage, 'paused');
    // Its writer may not delete it once it was started.
    assert.equal(removed.status, 403);
  });

  it('shows an orchestrator no words of a goal or its tasks', async () => {
    const goal = await written('steerer');
    const read = await call('cli', 'GET', `/${goal.id}`);
    const { goal: stored } = await expectJson(read, 200);
    const [page] = stored.tasks;
    const added = await d.adminFetch('/api/v1/tasks/planned', {
      method: 'POST',
      body: JSON.stringify({
        project: 'alpha',
        title: 'Page that follows',
        goal: goal.id,
        needs: [page.id],
      }),
    });
    await expectJson(added, 201);
    const moved = await d.adminFetch(`/api/v1/tasks/planned/${page.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ revision: page.revision, goal: null }),
    });
    await expectJson(moved, 200);

    const one = await call('orchestrator', 'GET', `/${goal.id}`);
    const all = await call('orchestrator', 'GET', '?project=alpha');
    const oneText = await one.text();
    const allText = await all.text();
    const text = `${oneText}${allText}`;

    const { goal: shown } = JSON.parse(oneText);
    assert.doesNotMatch(text, /Site of steerer|Words of the goal|Page of/);
    assert.match(text, new RegExp(goal.id));
    assert.deepEqual(
      shown.elsewhere.map((/** @type {{ id: string }} */ task) => task.id),
      [page.id]
    );
  });

  it('shows only goals of projects the caller reads', async () => {
    const hidden = await written('cli', 'bravo');

    const one = await call('steerer', 'GET', `/${hidden.id}`);
    const all = await call('steerer', 'GET', '');
    const { goals } = await expectJson(all, 200);
    const change = await call('steerer', 'PATCH', `/${hidden.id}`, {
      revision: 1,
      title: 'Mine now',
    });

    assert.equal(one.status, 404);
    assert.equal(change.status, 404);
    assert.ok(
      goals.every(
        (/** @type {{ projectId: string }} */ goal) =>
          goal.projectId === alpha.id
      )
    );
    assert.notEqual(alpha.id, bravo.id);
  });

  it('gives only an issue its owner saw or linked their rights', async context => {
    const { issues, tasks } = d.services;
    const store = openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });
    context.after(() => store.close());
    // A Git host that keeps whether the caller may have the issue delivered.
    context.mock.method(
      issues,
      'resolve',
      async (
        /** @type {{ issues: string[] }} */ links,
        /** @type {unknown} */ _project,
        /** @type {{ authorized?: boolean }} */ options
      ) => ({
        issues: links.issues.map(reference => {
          const key = String(reference.match(/\d+$/));

          return {
            kind: 'issue',
            url: `https://github.com/acme/alpha/issues/${key}`,
            key,
            path: 'acme/alpha',
            authorized: options.authorized,
          };
        }),
      })
    );
    await signIn('boss', { roles: ['owner'] });
    const goal = await written('cli');
    const { plan } = await preview('boss', goal.id);
    const started = await call('boss', 'POST', `/${goal.id}/start`, { plan });
    await expectJson(started, 200);

    for (const [who, issue] of [
      ['steerer', '#2'],
      ['boss', '#3'],
    ]) {
      const response = await d.httpFetch('/api/v1/tasks/planned', {
        method: 'POST',
        headers: { ...headers[who], 'content-type': 'application/json' },
        body: JSON.stringify({
          project: 'alpha',
          title: `Linked by ${who}`,
          goal: goal.id,
          issue,
        }),
      });
      await expectJson(response, 201);
    }

    /** @returns {Promise<Map<string, boolean[]>>} Delivery by job title */
    const delivered = async () => {
      const rows = await store.all(
        `SELECT title, issue_links FROM jobs
         WHERE title LIKE 'Linked by %' ORDER BY id DESC`
      );

      return new Map(
        rows.map(row => [
          String(row.title),
          JSON.parse(String(row.issue_links)).issues.map(
            (/** @type {{ authorized: boolean }} */ item) => item.authorized
          ),
        ])
      );
    };

    for (let n = 0; n < 4; n += 1) {
      await tasks.advanceGoals();
      await store.run(
        "UPDATE jobs SET state = 'running' WHERE state = 'queued'"
      );
    }

    const found = await delivered();
    assert.deepEqual(found.get('Linked by steerer'), [false]);
    assert.deepEqual(found.get('Linked by boss'), [true]);
  });

  it('lets a writer change and delete their own unstarted goal', async () => {
    const goal = await written('requester');
    const other = await written('steerer');
    const changed = await call('requester', 'PATCH', `/${goal.id}`, {
      revision: 1,
      body: 'Better words.',
    });
    const theirs = await call('requester', 'PATCH', `/${other.id}`, {
      revision: 1,
      title: 'Not mine',
    });
    const again = await call('requester', 'PATCH', `/${goal.id}`, {
      revision: 1,
      title: 'Late',
    });
    const removed = await call('requester', 'DELETE', `/${goal.id}`);

    assert.deepEqual(
      [changed.status, theirs.status, again.status, removed.status],
      [200, 403, 409, 200]
    );
  });
});
