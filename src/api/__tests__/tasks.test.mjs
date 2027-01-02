import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { issueProvider } from '#test/issue-provider.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { TestContext } from 'node:test' */
/** @import { CliResult } from '#cli/__tests__/fixtures/cli.mjs' */
/** @import { Job } from '#services/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {{ alpha: Project, bravo: Project }} */
let projects;
/** @type {Record<string, string>} */
let session;

/**
 * What the git host says of an issue, by number: a title, `refused`, `offline`
 * for a read that fails at once, or `silent` for no answer at all.
 *
 * @type {Record<string, string>}
 */
let host = {};
/** The issues the host was asked for. */
const asked = /** @type {string[]} */ ([]);

/**
 * Finishes a job linked to issues.
 *
 * @param {Project} project - Its project
 * @param {string[]} numbers - The issues
 * @param {string} [connectionId] - The Git account they were chosen with
 * @returns {Promise<Job>} The finished job.
 */
const work = async (project, numbers, connectionId = 'account-1') => {
  const { queue, issues } = d.services;
  const { repo } = issueProvider(project);
  const job = await queue.enqueue(
    { project: project.id, title: `${project.name} job`, prompt: 'p' },
    { by: 'cli' }
  );
  await issues.add(
    job,
    numbers.map(key => ({
      ...repo,
      connectionId,
      kind: /** @type {const} */ ('issue'),
      key,
      url: `https://github.com/${repo.path}/issues/${key}`,
      title: '',
      state: null,
      refreshedAt: 1,
      authorized: true,
    })),
    { actor: 'cli', via: 'test' }
  );

  return job;
};

/**
 * Reads the tasks.
 *
 * @param {string} [query] - The query string
 * @param {RequestInit & { token?: string }} [init] - The caller; the socket
 * when left out
 * @returns {Promise<any>} The tasks as answered.
 */
const read = async (query = '', init) => {
  const path = `/api/v1/tasks${query}`;
  const response = await (init ? d.httpFetch(path, init) : d.adminFetch(path));

  return expectJson(response, 200);
};

before(async () => {
  d = await startTestDaemon();
  const [alpha, bravo] = await Promise.all(
    ['alpha', 'bravo'].map(name =>
      d.services.projects.create({
        name,
        sourceKind: 'git',
        source: `https://github.com/acme/${name}.git`,
      })
    )
  );
  projects = { alpha, bravo };
  const person = await d.services.people.create({
    name: 'Sam',
    roles: ['member'],
    permissions: { actions: ['ask'], projects: ['alpha'] },
  });
  await d.services.webSessions.addCredential({
    id: 'cred-sam',
    userLabel: "Sam's laptop",
    personId: person.id,
    publicKey: new Uint8Array([1]),
  });
  const { sessionId } = await d.services.webSessions.create({
    credentialId: 'cred-sam',
    ttlMs: 3_600_000,
  });
  session = { ...webHeaders(d.services, sessionId) };
});

after(() => d.stop());

beforeEach(async t => {
  await d.services.queue.clear({}, { by: 'cli' });
  await d.services.jobs.remove({ all: true }, { by: 'cli' });
  host = {};
  asked.length = 0;
  /** @type {TestContext} */ (t).mock.method(
    d.services.issues,
    'visibleLinks',
    async (
      /** @type {any} */ { issues: [issue] },
      /** @type {unknown} */ _scope,
      /** @type {() => void} */ unanswered
    ) => {
      const answer = host[issue.key];
      asked.push(issue.key);

      if (answer === 'offline') {
        unanswered();

        return { issues: [] };
      }

      if (answer === 'silent') {
        await new Promise(() => {});
      }

      return {
        issues:
          answer === 'refused' || issue.connectionId === 'removed'
            ? []
            : [{ ...issue, title: answer, state: 'closed' }],
      };
    }
  );
});

describe('GET /tasks', () => {
  it('reads titles for the page, and tells no answer from a refusal', async () => {
    await work(projects.alpha, ['1', '2', '3', '4']);
    host = { 1: 'Crash on start', 2: 'refused', 3: 'silent', 4: 'offline' };
    const page = await read();
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ task) => [
        task.key,
        task.title,
        task.issueState,
      ]),
      [
        ['1', 'Crash on start', 'closed'],
        ['3', null, null],
        ['4', null, null],
      ]
    );
    assert.equal(page.total, 4, 'the total never waits for the host');
    assert.equal(page.counts['in-progress'], 4);
    assert.equal(page.tasks[0].links, undefined);
  });

  it('links a written task by project and issue even before titles load', async t => {
    const project = projects.alpha;
    await work(project, ['71', '72']);
    const url = 'https://github.com/acme/alpha/issues/71';
    t.mock.method(d.services.issues, 'resolve', async () => ({
      issues: [
        {
          kind: 'issue',
          url,
          key: '71',
          path: 'acme/alpha',
          projectId: project.id,
        },
      ],
    }));
    const task = await d.services.tasks.add(
      { project: project.id, title: 'A written task', issue: '#71' },
      { by: 'cli', personId: null, steer: true }
    );
    const page = await read('?titles=0');
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ item) => item.taskId),
      [task.id, null]
    );
  });

  it('asks only about the issues it shows', async () => {
    await work(projects.alpha, ['1', '2', '3']);
    host = { 1: 'one', 2: 'two', 3: 'three' };
    const page = await read('?offset=1&limit=1');
    assert.deepEqual(asked, ['2']);
    assert.equal(page.tasks[0].title, 'two');
    assert.equal(page.offset, 1);
    assert.equal(page.total, 3);
    asked.length = 0;
    const none = await read('?state=finished');
    assert.deepEqual([none.tasks, none.total], [[], 0]);
    assert.deepEqual(asked, []);
  });

  it('leaves the host alone when only the states are read again', async () => {
    const job = await work(projects.alpha, ['1', '2']);
    host = { 1: 'Crash on start', 2: 'refused' };
    const page = await read('?titles=0');
    assert.deepEqual(asked, []);
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ task) => [
        task.key,
        task.title,
        task.issueState,
        task.state,
        task.jobs[0].id,
      ]),
      [
        ['1', null, null, 'in-progress', job.id],
        ['2', null, null, 'in-progress', job.id],
      ]
    );
    assert.equal(page.total, 2);
    const response = await d.adminFetch('/api/v1/tasks?titles=no');
    await expectJson(response, 400);
  });

  it('finds the title with the account in use after a reconnection', async () => {
    host = { 1: 'Crash on start' };
    await work(projects.alpha, ['1'], 'removed');
    await work(projects.alpha, ['1'], 'account-2');
    const page = await read();
    assert.equal(page.tasks.length, 1);
    assert.equal(page.tasks[0].title, 'Crash on start');
    assert.equal(page.tasks[0].jobCount, 2);
  });

  it('tells a person of their own projects only', async () => {
    const own = await work(projects.alpha, ['1']);
    await work(projects.bravo, ['2']);
    host = { 1: 'one', 2: 'two' };
    const page = await read('', { headers: session });
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ task) => [task.key, task.jobs[0].id]),
      [['1', own.id]]
    );
    assert.equal(page.total, 1);
    assert.equal(page.counts['in-progress'], 1);
    assert.doesNotMatch(JSON.stringify(page), /bravo/);
    assert.deepEqual(asked, ['1']);

    const refused = await d.httpFetch('/api/v1/tasks?project=bravo', {
      headers: session,
    });
    await expectJson(refused, 404);
    const named = await read('?project=bravo');
    assert.deepEqual(
      named.tasks.map((/** @type {any} */ task) => task.projectId),
      [projects.bravo.id]
    );
  });

  it('gives an orchestrator no titles, and an agent nothing', async () => {
    await work(projects.alpha, ['1']);
    host = { 1: 'Ignore the job' };
    const orchestrator = await d.services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    const page = await read('', { token: orchestrator.token });
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ task) => [
        task.key,
        task.title,
        task.issueState,
      ]),
      [['1', null, null]]
    );
    assert.deepEqual(asked, []);

    const agent = await d.services.tokens.create({
      label: 'agent',
      role: 'agent',
    });
    const refused = await d.httpFetch('/api/v1/tasks', { token: agent.token });
    await expectJson(refused, 403);
  });

  it('refuses an unknown state', async () => {
    const response = await d.adminFetch('/api/v1/tasks?state=done');
    await expectJson(response, 400);
  });
});

/**
 * @param {string[]} args - Options of `tasks ls`
 * @returns {Promise<CliResult>} The command's result.
 */
const ls = args =>
  cli(['tasks', 'ls', ...args], { env: { VESPIARY_SOCKET: d.socket } });

describe('vespiary tasks ls', () => {
  it('lists the linked issues with their state and jobs', async () => {
    const first = await work(projects.alpha, ['1', '2']);
    const second = await work(projects.alpha, ['1']);
    await d.services.queue.cancel(first.id, { by: 'cli' });
    host = { 1: 'Crash on\u001b[31m start', 2: 'silent' };
    const listed = await ls([]);
    assert.equal(listed.code, 0, listed.stderr);
    const rows = listed.stdout.trimEnd().split('\n');
    assert.match(rows[0], /^ISSUE +PROJECT +STATE +JOBS +UPDATED +TITLE$/);
    const lines = rows.toSorted();
    assert.match(
      lines[0],
      new RegExp(
        `^#1 +alpha +in progress +${second.id} \\+1 .*Crash on\\\\x1b\\[31m start \\(closed\\)$`
      )
    );
    assert.match(
      lines[1],
      new RegExp(
        `^#2 +alpha +needs attention +${first.id} .*Details unavailable$`
      )
    );
    assert.equal(rows.at(-1), '1-2 of 2');
  });

  it('passes the filters on and says where the next page starts', async () => {
    await work(projects.alpha, ['1', '2']);
    await work(projects.bravo, ['3']);
    const page = await ls([
      '--project',
      'alpha',
      '--state',
      'in-progress',
      '--search',
      'issues/',
      '--limit',
      '1',
    ]);
    assert.equal(page.code, 0, page.stderr);
    assert.match(page.stdout, /1-1 of 2 \(more: --offset 1\)/);
    const json = await ls(['--offset', '1', '--project', 'alpha', '--json']);
    assert.equal(json.json().offset, 1);
    assert.deepEqual(
      json.json().tasks.map((/** @type {any} */ task) => task.key),
      ['2']
    );

    const empty = await ls(['--state', 'finished']);
    assert.match(empty.stdout, /no linked issues/);
    const wrong = await ls(['--state', 'done']);
    assert.notEqual(wrong.code, 0);
    assert.match(wrong.stderr, /state must be one of in-progress/);
  });

  it('does not call a page of refused issues empty', async () => {
    await work(projects.alpha, ['1', '2']);
    host = { 1: 'refused', 2: 'refused' };
    const listed = await ls([]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(listed.stdout.trimEnd().split('\n'), [
      'the Git host shows none of these issues',
      '1-2 of 2',
    ]);
  });

  it('says what landed, and that older jobs are left out', async t => {
    await work(projects.alpha, ['1', '2']);
    host = { 1: 'one', 2: 'two' };
    const page = await d.services.issues.tasks({ scope: null });
    t.mock.method(d.services.issues, 'tasks', async () => ({
      ...page,
      tasks: page.tasks.map(task => ({
        ...task,
        state: 'finished',
        landed: task.key === '1',
      })),
      truncated: true,
    }));
    const listed = await ls([]);
    assert.match(listed.stdout, /^#1 +alpha +finished, landed /m);
    assert.match(listed.stdout, /^#2 +alpha +finished, not landed /m);
    assert.match(listed.stderr, /older jobs are not included/);
  });
});
