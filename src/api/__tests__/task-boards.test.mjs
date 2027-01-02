import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { besideDaemon } from '#test/beside.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';

import { webHeaders } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

const BOARDS = '/api/v1/tasks/boards';
const TASKS = '/api/v1/tasks/planned';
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
 * @param {string} group - What they may do
 * @param {string[]} projects - Where
 */
const member = async (name, group, projects) => {
  const person = await d.services.people.create({
    name,
    groups: [{ group, projects }],
  });
  await d.services.webSessions.addCredential({
    id: `cred-${name}`,
    userLabel: `${name}'s laptop`,
    personId: person.id,
    publicKey: new Uint8Array([1]),
  });
  const session = await d.services.webSessions.create({
    credentialId: `cred-${name}`,
    ttlMs: 3_600_000,
  });
  const sessionId = session.sessionId;
  ids[name] = person.id;
  headers[name] = { ...webHeaders(d.services, sessionId), origin: ORIGIN };
};

/**
 * @param {string} who - A person or token name, or `cli` for the socket
 * @param {string} method - The method
 * @param {string} url - The whole path
 * @param {unknown} [body] - The JSON body
 * @returns {Promise<Response>} The answer
 */
const request = (who, method, url, body) => {
  const init = {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  };

  if (who === 'cli') {
    return d.adminFetch(url, init);
  }

  return d.httpFetch(url, {
    ...init,
    headers: {
      ...headers[who],
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
  });
};

/**
 * @param {string} who - The caller
 * @param {string} path - Below the boards
 * @returns {Promise<any>} What a GET answers
 */
const read = async (who, path) => {
  const response = await request(who, 'GET', `${BOARDS}${path}`);
  const body = await expectJson(response, 200);

  return body;
};

/**
 * @param {string} who - The caller
 * @param {Record<string, unknown>} fields - The board
 * @returns {Promise<any>} The board as made
 */
const made = async (who, fields) => {
  const response = await request(who, 'POST', BOARDS, fields);
  const answer = await expectJson(response, 201);

  return answer.board;
};

/**
 * @param {string} title - A task
 * @param {{ project?: string, person?: string, body?: string }} [fields] - More
 * of it
 * @returns {Promise<any>} It, written over the socket
 */
const written = async (title, fields = {}) => {
  const response = await request('cli', 'POST', TASKS, {
    project: 'alpha',
    title,
    ...fields,
  });
  const answer = await expectJson(response, 201);

  return answer.task;
};

/**
 * @param {string} id - A task
 * @param {string} state - The state it is saved with
 */
const saved = async (id, state) => {
  await besideDaemon(join(d.home, 'vespiary.db'), db =>
    db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run(state, id)
  );
};

/**
 * @param {any} page - The tasks of a board
 * @returns {Record<string, string[]>} The titles by column
 */
const byColumn = page =>
  Object.fromEntries(
    page.columns.map((/** @type {any} */ column) => [
      column.name,
      page.tasks
        .filter((/** @type {any} */ task) => task.columnId === column.id)
        .map((/** @type {any} */ task) => task.title),
    ])
  );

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
      })
    )
  );
  await member('reader', 'read', [alpha.id]);
  await member('requester', 'triage', [alpha.id]);
  await member('steerer', 'write', [alpha.id]);
  await member('both', 'write', [alpha.id, bravo.id]);

  for (const role of /** @type {const} */ ([
    'admin',
    'orchestrator',
    'observer',
  ])) {
    const issued = await d.services.tokens.create({ label: role, role });
    headers[role] = { authorization: `Bearer ${issued.token}` };
  }
});

after(() => d.stop());

describe('boards of tasks', () => {
  it('answers no board and leaves the list of tasks as it was', async () => {
    const listed = await read('cli', '');
    assert.deepEqual(listed, { boards: [] });
    const response = await request('cli', 'GET', `${TASKS}?view=board`);
    const page = await expectJson(response, 200);
    assert.deepEqual(Object.keys(page.columns), [
      'todo',
      'active',
      'needs-you',
    ]);
  });

  it('starts with four columns and stands each task by its state', async () => {
    const board = await made('cli', { name: 'Everything' });
    assert.deepEqual(
      board.columns.map((/** @type {any} */ column) => [
        column.name,
        column.states,
      ]),
      [
        ['To do', []],
        ['In progress', ['queued', 'running', 'review', 'landing']],
        ['Needs you', ['needs-you']],
        ['Done', ['done']],
      ]
    );
    assert.equal(board.projects, null);
    assert.equal(board.shared, false);

    await written('Waiting');
    const running = await written('Working');
    await saved(running.id, 'running');
    const stuck = await written('Stuck');
    await saved(stuck.id, 'needs-you');
    const landed = await written('Finished');
    const left = await written('Dropped');

    for (const [task, stage] of [
      [landed, 'done'],
      [left, 'dropped'],
    ]) {
      const response = await request('cli', 'PATCH', `${TASKS}/${task.id}`, {
        revision: task.revision,
        stage,
      });
      assert.equal(response.status, 200);
    }

    const page = await read('cli', `/${board.id}/tasks?view=board`);
    assert.deepEqual(byColumn(page), {
      'To do': ['Waiting'],
      'In progress': ['Working'],
      'Needs you': ['Stuck'],
      Done: ['Finished'],
    });
    assert.equal(page.total, 4);
    assert.equal(page.unplaced, 0);
    assert.equal('body' in page.tasks[0], false);
    const one = await read(
      'cli',
      `/${board.id}/tasks?view=board&column=${board.columns[0].id}`
    );
    assert.deepEqual(
      one.tasks.map((/** @type {any} */ task) => [task.title, 'body' in task]),
      [['Waiting', false]]
    );
    assert.equal(one.total, 1);

    const table = await read('cli', `/${board.id}/tasks?sort=title`);
    assert.deepEqual(
      table.tasks.map((/** @type {any} */ task) => task.title),
      ['Finished', 'Stuck', 'Waiting', 'Working']
    );
    assert.equal(table.tasks[0].body, '');

    // Without a column for what nobody started, it is counted, not shown.
    const changed = await request('cli', 'PATCH', `${BOARDS}/${board.id}`, {
      revision: board.revision,
      columns: [
        { ...board.columns[1], states: ['running'] },
        { name: 'Left', states: ['left-out'] },
      ],
    });
    const answer = await expectJson(changed, 200);
    const narrow = answer.board;
    assert.equal(narrow.columns[0].id, board.columns[1].id);
    const rest = await read('cli', `/${board.id}/tasks?view=board`);
    assert.deepEqual(byColumn(rest), {
      'In progress': ['Working'],
      Left: ['Dropped'],
    });
    assert.equal(rest.unplaced, 2);

    const stale = await request('cli', 'PATCH', `${BOARDS}/${board.id}`, {
      revision: board.revision,
      name: 'Late',
    });
    assert.equal(stale.status, 409);
    const gone = await request('cli', 'DELETE', `${BOARDS}/${board.id}`);
    assert.equal(gone.status, 200);
    const kept = await request('cli', 'GET', TASKS);
    const { open, done, leftOut } = await expectJson(kept, 200);
    assert.deepEqual([open, done, leftOut], [3, 1, 1]);
  });

  it('holds a state once and gives each column its own name', async () => {
    for (const columns of [
      [
        { name: 'A', states: ['running'] },
        { name: 'B', states: ['running'] },
      ],
      [{ name: 'A' }, { name: 'a' }],
      [{ name: 'A', states: ['todo'] }],
      Array.from({ length: 13 }, (_, index) => ({ name: `C${index}` })),
    ]) {
      const response = await request('cli', 'POST', BOARDS, {
        name: 'Bad',
        columns,
      });
      assert.equal(response.status, 400, JSON.stringify(columns));
    }

    const nameless = await request('cli', 'POST', BOARDS, {
      name: 'Shared',
      shared: true,
    });
    assert.equal(nameless.status, 400);
  });

  it('keeps a private board to its maker', async () => {
    const mine = await made('requester', { name: 'Only mine' });

    for (const who of ['steerer', 'admin', 'cli', 'observer']) {
      const listed = await read(who, '');
      assert.equal(listed.boards.length, 0, who);
      const one = await request(who, 'GET', `${BOARDS}/${mine.id}`);
      assert.equal(one.status, 404, who);
      const tasks = await request(who, 'GET', `${BOARDS}/${mine.id}/tasks`);
      assert.equal(tasks.status, 404, who);
    }

    const other = await request('steerer', 'DELETE', `${BOARDS}/${mine.id}`);
    assert.equal(other.status, 404);
    const own = await read('requester', '');
    assert.equal(own.boards[0].editable, true);
    const reading = await request('reader', 'POST', BOARDS, { name: 'No' });
    assert.equal(reading.status, 403);
    await request('requester', 'DELETE', `${BOARDS}/${mine.id}`);
  });

  it('shows a shared board only to who reads every project it names', async () => {
    await written('In bravo', { project: 'bravo' });
    const unsteered = await request('requester', 'POST', BOARDS, {
      name: 'Team',
      shared: true,
      projects: ['alpha'],
    });
    assert.equal(unsteered.status, 403);
    const unread = await request('steerer', 'POST', BOARDS, {
      name: 'Team',
      shared: true,
      projects: ['alpha', 'bravo'],
    });
    assert.equal(unread.status, 404);

    const wide = await made('both', {
      name: 'Secret plan',
      shared: true,
      projects: ['alpha', 'bravo'],
    });

    for (const who of ['steerer', 'reader']) {
      const listed = await request(who, 'GET', BOARDS);
      const text = await listed.text();
      assert.equal(text.includes('Secret plan'), false, who);
      const one = await request(who, 'GET', `${BOARDS}/${wide.id}`);
      assert.equal(one.status, 404, who);
      const change = await request(who, 'PATCH', `${BOARDS}/${wide.id}`, {
        revision: 1,
        name: 'Taken',
      });
      assert.notEqual(change.status, 200, who);
    }

    const seen = await read('observer', '');
    assert.equal(seen.boards[0].name, 'Secret plan');
    assert.equal(seen.boards[0].editable, false);

    const narrow = await made('both', {
      name: 'Alpha only',
      shared: true,
      projects: ['alpha'],
    });
    const forReader = await read('reader', '');
    assert.deepEqual(
      forReader.boards.map((/** @type {any} */ board) => [
        board.name,
        board.editable,
      ]),
      [['Alpha only', false]]
    );
    const forSteerer = await read('steerer', '');
    assert.equal(forSteerer.boards[0].editable, true);
    const widened = await request(
      'steerer',
      'PATCH',
      `${BOARDS}/${narrow.id}`,
      { revision: 1, projects: ['alpha', 'bravo'] }
    );
    assert.equal(widened.status, 404);
    const taken = await request('steerer', 'PATCH', `${BOARDS}/${narrow.id}`, {
      revision: 1,
      shared: false,
    });
    assert.equal(taken.status, 403);
    const page = await read('reader', `/${narrow.id}/tasks`);
    assert.equal(
      page.tasks.some((/** @type {any} */ task) => task.projectId !== alpha.id),
      false
    );

    for (const board of [wide, narrow]) {
      await request('both', 'DELETE', `${BOARDS}/${board.id}`);
    }
  });

  it('cuts a private board of every project to what its maker reads', async () => {
    const board = await made('requester', {
      name: 'All I read',
    });
    const page = await read('requester', `/${board.id}/tasks?limit=100`);
    assert.ok(page.total > 0);
    assert.equal(
      page.tasks.every(
        (/** @type {any} */ task) => task.projectId === alpha.id
      ),
      true
    );
    await request('requester', 'DELETE', `${BOARDS}/${board.id}`);
  });

  it('gives an orchestrator no words, and applies none of them', async () => {
    const board = await made('cli', {
      name: 'Hush hush',
      shared: true,
      projects: ['alpha'],
      filter: { q: 'zebra' },
      columns: [{ name: 'Quiet words' }],
    });
    const task = await written('Feed the zebra', { body: 'With hay.' });

    const mine = await read('cli', `/${board.id}/tasks`);
    assert.deepEqual(
      mine.tasks.map((/** @type {any} */ item) => item.id),
      [task.id]
    );

    for (const path of [
      '',
      `/${board.id}`,
      `/${board.id}/tasks`,
      `/${board.id}/tasks?view=board&limit=100`,
      `/${board.id}/tasks?q=zebra&sort=title`,
    ]) {
      const response = await request('orchestrator', 'GET', `${BOARDS}${path}`);
      const text = await response.text();
      assert.equal(response.status, 200, path);

      for (const word of ['Hush', 'Quiet', 'zebra', 'hay', 'Waiting']) {
        assert.equal(text.includes(word), false, `${path}: ${word}`);
      }
    }

    const all = await read('orchestrator', `/${board.id}/tasks?limit=100`);
    const other = await read('orchestrator', `/${board.id}/tasks?q=nothing`);
    assert.ok(all.total > 1);
    assert.equal(other.total, all.total);
    await request('cli', 'DELETE', `${BOARDS}/${board.id}`);
  });

  it('narrows to a person, to nobody and to words', async () => {
    await written('Theirs', { person: ids.steerer });

    for (const [person, who, expected] of [
      ['me', 'steerer', ['Theirs']],
      [ids.steerer, 'requester', ['Theirs']],
      ['me', 'requester', []],
    ]) {
      const board = await made(String(who), {
        name: `${person} ${who}`,
        filter: { person },
      });
      const page = await read(String(who), `/${board.id}/tasks`);
      assert.deepEqual(
        page.tasks.map((/** @type {any} */ task) => task.title),
        expected
      );
      await request(String(who), 'DELETE', `${BOARDS}/${board.id}`);
    }

    const board = await made('cli', {
      name: 'Nobody',
      filter: { person: 'nobody', q: 'zebra' },
    });
    const page = await read('cli', `/${board.id}/tasks`);
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ task) => task.title),
      ['Feed the zebra']
    );
    await request('cli', 'DELETE', `${BOARDS}/${board.id}`);
  });

  it('fills a board by hand from its own projects', async () => {
    const board = await made('steerer', {
      name: 'Picked',
      shared: true,
      membership: 'added',
      projects: ['alpha'],
    });
    const url = `${BOARDS}/${board.id}`;
    const inside = await written('Pick me');
    const outside = await written('Not me', { project: 'bravo' });
    const empty = await read('steerer', `/${board.id}/tasks`);
    assert.equal(empty.total, 0);

    const found = await read('steerer', `/${board.id}/candidates?q=me`);
    assert.deepEqual(
      found.tasks.map((/** @type {any} */ task) => task.title),
      ['Pick me']
    );
    const refused = await request('requester', 'POST', `${url}/tasks`, {
      task: inside.id,
    });
    assert.equal(refused.status, 403);
    const unread = await request('steerer', 'POST', `${url}/tasks`, {
      task: outside.id,
    });
    assert.equal(unread.status, 404);
    const foreign = await request('both', 'POST', `${url}/tasks`, {
      task: outside.id,
    });
    assert.equal(foreign.status, 409);

    for (let turn = 0; turn < 2; turn++) {
      const added = await request('steerer', 'POST', `${url}/tasks`, {
        task: inside.id,
      });
      assert.equal(added.status, 200);
    }

    await saved(inside.id, 'needs-you');
    const listed = await read('reader', '');
    assert.equal(
      listed.boards.find((/** @type {any} */ item) => item.id === board.id)
        .needsYou,
      1
    );
    const page = await read('reader', `/${board.id}/tasks`);
    assert.deepEqual(
      page.tasks.map((/** @type {any} */ task) => task.title),
      ['Pick me']
    );
    const rest = await read('steerer', `/${board.id}/candidates?q=me`);
    assert.equal(rest.tasks.length, 0);
    const taken = await request(
      'steerer',
      'DELETE',
      `${url}/tasks/${inside.id}`
    );
    assert.equal(taken.status, 200);
    const emptied = await read('steerer', `/${board.id}/tasks`);
    assert.equal(emptied.total, 0);

    const matching = await made('steerer', { name: 'Found' });
    const put = await request(
      'steerer',
      'POST',
      `${BOARDS}/${matching.id}/tasks`,
      { task: inside.id }
    );
    assert.equal(put.status, 409);
  });

  it('moves a card for who may change the board, and starts nothing', async () => {
    const board = await made('steerer', {
      name: 'Moves',
      shared: true,
      projects: ['alpha'],
      columns: [
        { name: 'Now' },
        { name: 'Later' },
        { name: 'Busy', states: ['running'] },
      ],
    });
    const [, later, busy] = board.columns;
    const task = await written('Move me');
    const url = `${BOARDS}/${board.id}/tasks/${task.id}/move`;

    for (const who of [
      'reader',
      'requester',
      'admin',
      'observer',
      'orchestrator',
    ]) {
      const refused = await request(who, 'POST', url, { column: later.id });
      assert.equal(refused.status, 403, who);
    }

    const working = await request('steerer', 'POST', url, { column: busy.id });
    assert.equal(working.status, 409);
    const unread = await written('Elsewhere', { project: 'bravo' });
    const hidden = await request(
      'steerer',
      'POST',
      `${BOARDS}/${board.id}/tasks/${unread.id}/move`,
      { column: later.id }
    );
    assert.equal(hidden.status, 404);

    const moved = await request('steerer', 'POST', url, { column: later.id });
    const answer = await expectJson(moved, 200);
    assert.deepEqual(answer, { moved: true });
    const page = await read('reader', `/${board.id}/tasks?view=board`);
    assert.deepEqual(byColumn(page).Later, ['Move me']);
    const shown = await request('cli', 'GET', `${TASKS}/${task.id}`);
    const now = await expectJson(shown, 200);
    assert.deepEqual(
      [now.task.state, now.task.revision, now.task.jobCount],
      ['todo', task.revision, 0]
    );

    await saved(task.id, 'running');
    const late = await request('steerer', 'POST', url, { column: later.id });
    assert.equal(late.status, 409);
  });

  it('names a shared board and its card in the audit log, no private one', async () => {
    const task = await written('Audited card');
    const shared = await made('cli', {
      name: 'Open plan',
      shared: true,
      membership: 'added',
      projects: ['alpha'],
    });
    const own = await made('cli', {
      name: 'My secret plan',
      membership: 'added',
    });

    for (const board of [shared, own]) {
      const url = `${BOARDS}/${board.id}`;
      await request('cli', 'POST', `${url}/tasks`, { task: task.id });
      await request('cli', 'DELETE', `${url}/tasks/${task.id}`);
      await request('cli', 'PATCH', url, {
        revision: board.revision,
        layout: 'table',
      });
      await request('cli', 'DELETE', url);
    }

    const { entries } = await d.services.audit.page({ limit: 100 });
    const namesOf = (/** @type {string} */ target) =>
      entries
        .filter(entry => entry.target === target)
        .map(entry => [entry.action, entry.data.name, entry.data.task]);

    assert.deepEqual(namesOf(shared.id).toReversed(), [
      ['task.board-add', 'Open plan', undefined],
      ['task.card-add', 'Open plan', 'Audited card'],
      ['task.card-remove', 'Open plan', 'Audited card'],
      ['task.board-update', 'Open plan', undefined],
      ['task.board-remove', 'Open plan', undefined],
    ]);
    assert.deepEqual(namesOf(own.id).toReversed(), [
      ['task.board-add', undefined, undefined],
      ['task.card-add', undefined, 'Audited card'],
      ['task.card-remove', undefined, 'Audited card'],
      ['task.board-update', undefined, undefined],
      ['task.board-remove', undefined, undefined],
    ]);
  });

  it('previews filters only for editors, within their read scope and without saving', async () => {
    const board = await made('steerer', {
      name: 'Preview',
      shared: true,
      projects: ['alpha'],
      filter: { q: 'no matches here' },
    });
    await written('Preview alpha');
    await written('Preview bravo', { project: 'bravo' });
    const path = `/${board.id}/tasks`;
    const draft = encodeURIComponent(
      JSON.stringify({ projects: null, filter: { q: 'Preview' } })
    );
    const query = `${path}?preview=${draft}`;
    const page = await read('steerer', query);
    assert.equal(page.total, 1);
    assert.equal(page.tasks[0].title, 'Preview alpha');
    const original = await read('steerer', path);
    assert.equal(original.total, 0);
    const denied = await request('reader', 'GET', BOARDS + query);
    assert.equal(denied.status, 403);
    const malformed = await request(
      'steerer',
      'GET',
      `${BOARDS + path}?preview=bad`
    );
    assert.equal(malformed.status, 400);
  });
});
