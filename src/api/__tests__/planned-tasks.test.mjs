import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

const PATH = '/api/v1/tasks/planned';
const ORIGIN = 'https://dashboard.example';

/** @type {TestDaemon} */
let d;
/** @type {Project} */
let alpha;
/** @type {Project} */
let bravo;
/** @type {Record<string, Record<string, string>>} */
const headers = {};
/** @type {Record<string, string>} */
const ids = {};

/**
 * @param {string} name - A person, signed in on the dashboard
 * @param {string} group - What they may do in alpha
 */
const member = async (name, group) => {
  const person = await d.services.people.create({
    name,
    groups: [{ group, projects: [alpha.id] }],
  });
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
  ids[name] = person.id;
  headers[name] = { ...webHeaders(d.services, sessionId), origin: ORIGIN };
};

/**
 * @param {string} who - A person or token name, or `cli` for the socket
 * @param {string} method - The method
 * @param {string} path - Below the list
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
 * @param {string} title - A task
 * @param {string} [project] - Where
 * @returns {Promise<any>} It, written over the socket
 */
const written = async (title, project = 'alpha') => {
  const response = await call('cli', 'POST', '', { project, title });
  const { task } = await expectJson(response, 201);

  return task;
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

  for (const [name, permissions] of Object.entries({
    ownToken: ['ask', 'request', 'queue', 'steer'],
    noQueue: ['ask', 'request', 'steer'],
  })) {
    const { token } = await d.services.tokens.createFor({
      personId: ids.steerer,
      label: name,
      permissions: /** @type {any} */ (permissions),
    });
    headers[name] = { authorization: `Bearer ${token}` };
  }
});

after(() => d.stop());

describe('tasks somebody writes down', () => {
  it('lets a person who may post requests add one, and steer to start it', async () => {
    const body = { project: 'alpha', title: 'Add dark mode' };
    const refused = await call('asker', 'POST', '', body);
    const added = await call('requester', 'POST', '', body);
    const { task } = await expectJson(added, 201);
    assert.equal(refused.status, 403);
    assert.equal(task.createdBy, `person:${ids.requester}`);
    assert.equal(task.state, 'todo');

    const start = { revision: task.revision };
    for (const who of ['asker', 'requester', 'noQueue']) {
      const answer = await call(who, 'POST', `/${task.id}/start`, start);
      assert.equal(answer.status, 403, who);
    }
    const move = await call('requester', 'POST', `/${task.id}/move`, {
      to: 'top',
    });
    assert.equal(move.status, 403);

    const started = await call('steerer', 'POST', `/${task.id}/start`, start);
    const { task: running } = await expectJson(started, 200);
    assert.equal(running.state, 'queued');
    const job = await d.services.jobs.get(running.jobId);
    assert.equal(job.createdBy, `person:${ids.steerer}`);
    assert.equal(job.metadata.askedFor, ids.requester);
    assert.ok(!job.requesterPersonId);

    const again = await call('steerer', 'POST', `/${task.id}/start`, {
      revision: running.revision,
    });
    assert.equal(again.status, 409);
  });

  it('takes no write from a token with a role of its own', async () => {
    const task = await written('For people only');
    const writes = /** @type {const} */ ([
      ['POST', '', { project: 'alpha', title: 'x' }],
      ['PATCH', `/${task.id}`, { revision: 1, title: 'x' }],
      ['POST', `/${task.id}/move`, { to: 'top' }],
      ['POST', `/${task.id}/start`, { revision: 1 }],
    ]);

    for (const who of ['admin', 'operator', 'orchestrator', 'observer']) {
      for (const [method, path, body] of writes) {
        const answer = await call(who, method, path, body);
        assert.equal(answer.status, 403, `${who} ${method} ${path}`);
      }
    }
    const listed = await d.adminFetch('/api/v1/jobs?limit=100');
    const { jobs } = await expectJson(listed, 200);
    assert.ok(
      jobs.every(
        (/** @type {{ title: string }} */ job) =>
          job.title !== 'For people only'
      )
    );
  });

  it('shows an orchestrator no words of a task', async () => {
    const task = await written('Words of a person');

    const one = await call('orchestrator', 'GET', `/${task.id}`);
    const { task: seen } = await expectJson(one, 200);
    const all = await call('orchestrator', 'GET', '?project=alpha');
    const page = await expectJson(all, 200);
    const own = await call('observer', 'GET', `/${task.id}`);
    const { task: full } = await expectJson(own, 200);

    assert.deepEqual([seen.title, seen.body], ['', '']);
    assert.doesNotMatch(JSON.stringify(page), /Words of a person/);
    assert.equal(full.title, 'Words of a person');
  });

  it('starts one for a person token with the right', async () => {
    const task = await written('Over a token');

    const answer = await call('ownToken', 'POST', `/${task.id}/start`, {
      revision: task.revision,
    });
    const { task: started } = await expectJson(answer, 200);
    const job = await d.services.jobs.get(started.jobId);

    assert.equal(job.createdBy, `person:${ids.steerer}`);
    assert.ok(job.metadata.tokenId);
  });

  it('shows and changes only the tasks of readable projects', async () => {
    const hidden = await written('Elsewhere', 'bravo');

    const listed = await call('steerer', 'GET', '?limit=100');
    const page = await expectJson(listed, 200);
    const named = await call('steerer', 'GET', `?project=${bravo.id}`);
    const change = await call('steerer', 'PATCH', `/${hidden.id}`, {
      revision: 1,
      title: 'x',
    });
    const add = await call('steerer', 'POST', '', {
      project: 'bravo',
      title: 'x',
    });

    assert.ok(page.tasks.length > 0);
    assert.ok(
      page.tasks.every(
        (/** @type {{ projectId: string }} */ task) =>
          task.projectId === alpha.id
      )
    );
    assert.deepEqual(
      [named.status, change.status, add.status],
      [404, 404, 404]
    );
  });

  it('lets a person who may only post requests change their own alone', async () => {
    const body = { project: 'alpha', title: 'Mine' };
    const added = await call('requester', 'POST', '', body);
    const { task: own } = await expectJson(added, 201);
    const other = await written('Theirs');
    const change = { revision: 1, title: 'Changed' };

    const mine = await call('requester', 'PATCH', `/${own.id}`, change);
    const theirs = await call('requester', 'PATCH', `/${other.id}`, change);

    await expectJson(mine, 200);
    assert.equal(theirs.status, 403);
  });

  it('records who changed what', async () => {
    const task = await written('Audited');
    const patched = await call('steerer', 'PATCH', `/${task.id}`, {
      revision: 1,
      stage: 'dropped',
    });
    await expectJson(patched, 200);

    const entries = await d.services.audit.list({ limit: 100 });
    const actions = /** @type {{ target: string, action: string }[]} */ (
      /** @type {unknown} */ (entries)
    ).flatMap(row => (row.target === task.id ? [row.action] : []));

    assert.deepEqual(actions.toSorted(), ['task.add', 'task.update']);
  });
});
