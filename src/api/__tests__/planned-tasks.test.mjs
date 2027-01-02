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

  it('shows what a Start would queue to whoever could start it', async () => {
    const task = await written('Read me first');

    for (const who of ['asker', 'requester', 'noQueue', 'orchestrator']) {
      const answer = await call(who, 'GET', `/${task.id}/start`);
      assert.equal(answer.status, 403, who);
    }
    const answer = await call('steerer', 'GET', `/${task.id}/start`);
    const { preview } = await expectJson(answer, 200);

    assert.deepEqual(preview, {
      revision: task.revision,
      startable: true,
      title: 'Read me first',
      body: '',
      linked: null,
      issue: null,
      written: null,
    });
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

  it('links a job only for who may change both, and lists issues only for people', async () => {
    const task = await written('Has a job');
    const { id: job } = await d.services.queue.enqueue(
      { project: alpha.id, title: 'Has a job', prompt: 'x', mode: 'rw' },
      { by: 'cli' }
    );
    const path = `/${task.id}/jobs`;

    for (const who of ['requester', 'noQueue', 'admin', 'orchestrator']) {
      const answer = await call(who, 'POST', path, { job });
      assert.equal(answer.status, 403, who);
    }

    const linked = await call('steerer', 'POST', path, { job });
    const { task: seen } = await expectJson(linked, 200);
    const hidden = await call('orchestrator', 'GET', `/${task.id}`);
    const { task: blind } = await expectJson(hidden, 200);
    const byJob = await call('orchestrator', 'GET', `?job=${job}`);
    const found = await expectJson(byJob, 200);

    assert.deepEqual(seen.jobs, [
      { id: job, title: 'Has a job', state: 'queued', linked: true },
    ]);
    assert.doesNotMatch(JSON.stringify([blind, found]), /Has a job/);
    assert.equal(found.tasks[0].id, task.id);

    for (const who of ['asker', 'orchestrator', 'observer', 'admin']) {
      const answer = await call(who, 'GET', '/issues?project=alpha');
      assert.equal(answer.status, 403, who);
      const add = await call(who, 'POST', '/issues', {
        project: 'alpha',
        issue: '1',
      });
      assert.equal(add.status, 403, who);
    }

    const elsewhere = await call('requester', 'GET', '/issues?project=bravo');
    assert.equal(elsewhere.status, 404);
    const unlinked = await call('steerer', 'DELETE', `${path}/${job}`);
    const { task: bare } = await expectJson(unlinked, 200);

    assert.deepEqual(bare.jobs, []);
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

it('restricts issue previews and publication to people steering a project with writes enabled', async () => {
  const task = await written('Do not publish');
  const path = `/${task.id}/issue`;
  const confirmed = { confirm: true, digest: '0'.repeat(64) };
  const disabled = await call('steerer', 'GET', path);
  assert.equal(disabled.status, 403);
  const refused = await call('steerer', 'POST', path, confirmed);
  assert.equal(refused.status, 403);
  await d.services.projects.update(alpha.id, {
    providerOverrides: { ...alpha.providerOverrides, issues: { writes: true } },
  });
  for (const who of ['orchestrator', 'admin', 'operator', 'requester']) {
    const preview = await call(who, 'GET', path);
    const post = await call(who, 'POST', path, confirmed);
    assert.equal(preview.status, 403, who);
    assert.equal(post.status, 403, who);
  }
  for (const access of /** @type {const} */ (['jobs:read', 'jobs:write'])) {
    const { token } = await d.services.tokens.createFor({
      personId: ids.steerer,
      label: access,
      access: [access],
    });
    headers[access] = { authorization: `Bearer ${token}` };
    const expected = access === 'jobs:read' ? 403 : 409;
    const preview = await call(access, 'GET', path);
    const post = await call(access, 'POST', path, confirmed);
    assert.equal(preview.status, expected, access);
    assert.equal(post.status, expected, access);
  }
  const allowed = await call('noQueue', 'GET', path);
  assert.equal(allowed.status, 409);
  const message = await allowed.text();
  assert.match(message, /Connect a GitHub or GitLab account/);
});
