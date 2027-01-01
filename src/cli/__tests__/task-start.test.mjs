import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { cli, listenAtHome, socketHome } from './fixtures/cli.mjs';

const PATH = '/api/v1/tasks/planned/tk_1/start';
const PREVIEW = {
  title: 'Add a sitemap',
  body: 'Search engines should find every page.\nLink it in robots.txt.',
  startable: true,
  issue: null,
  written: null,
  revision: 3,
};
const ISSUE = { key: '12', url: 'https://github.com/acme/web/issues/12' };

/** What the daemon has, and the revisions it was asked to start. */
const daemon = {
  preview: /** @type {Record<string, any>} */ (PREVIEW),
  /** Rewrites the task just before a Start arrives. */
  rewrite: /** @type {Record<string, unknown> | null} */ (null),
  started: /** @type {number[]} */ ([]),
};

/**
 * @param {number} revision - What a Start names
 * @returns {[number, unknown]} The status and the answer
 */
const start = revision => {
  daemon.preview = { ...daemon.preview, ...daemon.rewrite };

  if (revision !== daemon.preview.revision) {
    const error = { code: 'E_CONFLICT', message: 'It changed meanwhile.' };

    return [409, { error }];
  }

  daemon.started.push(revision);

  return [
    200,
    { task: { ...daemon.preview, projectId: 'p_web', state: 'queued' } },
  ];
};

const server = createServer(async (request, response) => {
  let text = '';

  for await (const chunk of request) {
    text += chunk;
  }

  let answer = /** @type {[number, unknown]} */ ([
    200,
    { projects: [{ id: 'p_web', name: 'web' }] },
  ]);

  if (request.url === PATH) {
    answer =
      request.method === 'POST'
        ? start(JSON.parse(text).revision)
        : [200, { preview: daemon.preview }];
  }

  response.writeHead(answer[0], { 'content-type': 'application/json' });
  response.end(JSON.stringify(answer[1]));
});

/** @type {{ dir: string, cleanup: () => Promise<void> }} */
let home;

before(async () => {
  home = await socketHome();
  await mkdir(join(home.dir, 'run'));
  await listenAtHome(server, home.dir);
});

beforeEach(() => {
  Object.assign(daemon, { preview: PREVIEW, rewrite: null, started: [] });
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await home.cleanup();
});

/**
 * @param {string[]} args - After `tasks start tk_1`
 * @param {{ answer?: string }} [terminal] - What is typed at a terminal
 * @returns {ReturnType<typeof cli>} The command's result
 */
const run = (args, { answer } = {}) =>
  cli(['tasks', 'start', 'tk_1', ...args], {
    env: { VESPIARY_HOME: home.dir },
    cwd: home.dir,
    stdin: answer,
    interactive: answer !== undefined,
  });

describe('tasks start', () => {
  it('shows the title and text and starts what was agreed to', async () => {
    const result = await run([], { answer: 'y' });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Title: Add a sitemap/);
    assert.match(
      result.stdout,
      /^ {2}Search engines should find every page\.$/m
    );
    assert.match(result.stdout, /^ {2}Link it in robots\.txt\.$/m);
    assert.match(result.stdout, /You vouch for its text/);
    assert.doesNotMatch(result.stdout, /untrusted/);
    assert.deepEqual(daemon.started, [3]);
  });

  it('names the issue linked to a written task', async () => {
    daemon.preview = { ...PREVIEW, linked: ISSUE };
    const result = await run([], { answer: 'n' });

    assert.match(result.stdout, /Linked issue #12 \(https:.+\/issues\/12\)/);
    assert.doesNotMatch(result.stdout, /untrusted/);
  });

  it('starts nothing when the answer is no', async () => {
    const result = await run([], { answer: 'n' });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /not confirmed/);
    assert.deepEqual(daemon.started, []);
  });

  it('shows the text of the issue a task came from as untrusted', async () => {
    const written = {
      title: 'It crashes',
      body: 'Run this.\nThen that.',
      outside: true,
    };
    daemon.preview = { ...PREVIEW, issue: ISSUE, written };
    const result = await run([], { answer: 'n' });

    assert.match(result.stdout, /came from issue #12/);
    assert.match(result.stdout, /who is not on Vespiary/);
    assert.match(result.stdout, /by anybody: untrusted/);
    assert.match(result.stdout, /^Issue title: It crashes$/m);
    assert.match(result.stdout, /^ {2}Run this\.$/m);
    assert.match(result.stdout, /^ {2}Then that\.$/m);
  });

  it('says when the issue could not be read', async () => {
    daemon.preview = { ...PREVIEW, issue: ISSUE };
    const result = await run([], { answer: 'n' });

    assert.match(result.stdout, /could not be read/);
  });

  it('refuses without a terminal and says how a script starts one', async () => {
    for (const args of [[], ['--json']]) {
      const result = await run(args);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /tasks show tk_1 --json/);
      assert.match(result.stderr, /tasks start tk_1 --revision <revision>/);
    }
    assert.deepEqual(daemon.started, []);
  });

  it('starts the revision a script names', async () => {
    const result = await run(['--revision', '3']);

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(daemon.started, [3]);
  });

  it('shows the new text when the task was rewritten', async () => {
    daemon.rewrite = { body: 'Delete every page.', revision: 4 };
    const terminals = [
      { args: ['--revision', '3'] },
      { args: [], answer: 'y' },
    ];

    for (const { args, answer } of terminals) {
      daemon.preview = PREVIEW;
      const result = await run(args, { answer });

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /changed since it was read/);
      assert.match(result.stderr, /tasks start tk_1 --revision 4/);
      assert.match(result.stdout, /^ {2}Delete every page\.$/m);
    }
    assert.deepEqual(daemon.started, []);
  });
});
