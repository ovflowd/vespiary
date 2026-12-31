import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { json as readJson } from 'node:stream/consumers';
import { before, describe, it } from 'node:test';

import { cli } from './fixtures/cli.mjs';
import { d, env, fails, json, ok } from './fixtures/command-daemon.mjs';

it('changes a queue target on daemons that only expose the POST route', async t => {
  const requests = /** @type {unknown[]} */ ([]);
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/v1/jobs/j1/model') {
      res.writeHead(404).end();
      return;
    }
    const target = /** @type {Record<string, unknown>} */ (await readJson(req));
    requests.push(target);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'j1', ...target }));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const target = { provider: 'codex', model: null };
  for (const effort of [undefined, 'high']) {
    const result = await cli([
      'queue',
      'model',
      'j1',
      'codex',
      ...(effort ? ['--effort', effort] : []),
      '--url',
      `http://127.0.0.1:${address.port}`,
      '--json',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const expected = effort ? { ...target, effort } : target;
    assert.deepEqual(requests.at(-1), expected);
    assert.deepEqual(result.json(), { id: 'j1', ...expected });
  }
  assert.equal(requests.length, 2);
});

describe('queue, jobs, requests, approvals and board', () => {
  before(async () => {
    await ok([
      'projects',
      'add',
      'api',
      '--git',
      'https://example.com/api.git',
    ]);
  });

  it('enqueues, reorders, parks, resumes and cancels jobs', async () => {
    const first = await json([
      'queue',
      'add',
      'fix the login bug',
      '--provider',
      'codex:gpt-5.5',
      '--effort',
      'high',
      '-p',
      'api',
      '--priority',
      '5',
      '--cpu-cores',
      '1.5',
      '--cpu-affinity',
      '1,3',
    ]);
    const second = await json(
      ['queue', 'add', '-', '-p', 'api', '-t', 'Docs', '--mode', 'ro'],
      {
        stdin: 'write the docs\n',
      }
    );
    assert.equal(first.state, 'queued');
    assert.deepEqual(first.metadata.cpu, { cores: 1.5, affinity: '1,3' });
    assert.equal(first.effort, 'high');
    assert.equal(first.model, 'gpt-5.5');
    assert.equal(second.title, 'Docs');
    const noProject = await fails(['queue', 'add', 'orphan']);
    assert.match(noProject, /project/);
    const current = await json(['status']);
    await ok(['nodes', 'drain', current.node.id]);
    try {
      const waiting = await json(['queue', 'ls', '--limit', '1']);
      assert.deepEqual(waiting.held, {
        total: 2,
        reasons: { 'node draining': 2 },
      });
      const status = await json(['status']);
      assert.deepEqual(status.held, waiting.held);
      const text = await ok(['status']);
      assert.match(text.stdout, /held.*node draining/);
    } finally {
      await ok(['nodes', 'undrain', current.node.id]);
    }
    const listed = await json(['queue', 'ls']);
    assert.deepEqual(
      listed.jobs.map((/** @type {any} */ job) => job.id),
      [first.id, second.id]
    );
    const found = await json(['queue', 'ls', '--search', 'DOCS']);
    assert.deepEqual(
      found.jobs.map((/** @type {any} */ job) => job.id),
      [second.id]
    );
    const movedText = await ok(['queue', 'move', second.id, 'top']);
    assert.match(
      movedText.stdout,
      new RegExp(`${second.id} moved top: #1 \\(priority now 5, was 0\\)`)
    );
    const moved = await json(['queue', 'ls']);
    assert.equal(moved.jobs[0].id, second.id);
    const changed = await json(['queue', 'model', first.id, 'ollama:qwen3:8b']);
    assert.equal(changed.model, 'qwen3:8b');
    const pinned = await json(['queue', 'node', first.id, current.node.id]);
    assert.equal(pinned.nodeAffinity, current.node.id);
    const anywhere = await ok(['queue', 'node', first.id, 'any']);
    assert.match(anywhere.stdout, /runs on any node/);
    const nowhere = await fails(['queue', 'node', first.id, 'n_nowhere']);
    assert.match(nowhere, /not found/);
    await ok(['queue', 'prio', first.id, '10']);
    const shown = await json(['queue', 'show', first.id]);
    assert.equal(shown.priority, 10);
    assert.equal(shown.position, 1);
    const shownText = await ok(['queue', 'show', second.id]);
    assert.match(shownText.stdout, /position:\s+2/);
    await ok(['queue', 'park', first.id]);
    const parked = await json(['jobs', 'show', first.id]);
    assert.equal(parked.state, 'parked');
    await ok(['queue', 'resume', first.id]);
    await ok(['queue', 'cancel', first.id, '--reason', 'not needed']);
    const cancelled = await json(['jobs', 'show', first.id]);
    assert.equal(cancelled.state, 'cancelled');
    const badWhere = await fails(['queue', 'move', second.id, 'sideways']);
    assert.match(badWhere, /up|down|top|bottom/);
    const needsYes = await fails(['queue', 'clear']);
    assert.match(needsYes, /Cancel 1 queued job\(s\)\? .*--yes/);
    const unknownProject = await fails(['queue', 'clear', '--project', 'nope']);
    assert.match(unknownProject, /nope/);
    assert.doesNotMatch(unknownProject, /--yes/);
    const nothingParked = await ok(['queue', 'clear', '--state', 'parked']);
    assert.match(nothingParked.stdout, /nothing to clear/);
    const cleared = await json(['queue', 'clear', '--yes']);
    assert.equal(cleared.cancelled, 1);
    const history = await json([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--limit',
      '10',
    ]);
    assert.equal(history.jobs.length, 2);
    const usage = await json(['jobs', 'usage', first.id]);
    assert.equal(usage.jobId, first.id);
    const text = await ok(['jobs', 'ls']);
    assert.match(text.stdout, /cancelled/);
    const paged = await ok([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--limit',
      '1',
    ]);
    assert.match(
      paged.stdout,
      new RegExp(`1-1 of 2 \\(older: --before ${second.id}\\)`)
    );
    const older = await ok([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--limit',
      '1',
      '--before',
      second.id,
    ]);
    assert.match(
      older.stdout,
      new RegExp(`2-2 of 2 \\(newer: --after ${first.id}\\)`)
    );
    const bothWays = await fails([
      'jobs',
      'ls',
      '--before',
      first.id,
      '--after',
      second.id,
    ]);
    assert.match(bothWays, /not both/);
    const searched = await json([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--search',
      first.id.toUpperCase(),
    ]);
    assert.deepEqual(
      searched.jobs.map((/** @type {any} */ job) => job.id),
      [first.id]
    );

    const rerun = await json(['queue', 'rerun', first.id]);
    assert.equal(rerun.metadata.rerunOf, first.id);
    const rerunText = await ok(['jobs', 'show', rerun.id]);
    assert.match(rerunText.stdout, new RegExp(`rerun of:\\s+${first.id}`));
    const busy = await fails(['jobs', 'rm', rerun.id, '--yes']);
    assert.match(busy, /only succeeded, failed or cancelled/);
    const nothingNamed = await fails(['jobs', 'rm']);
    assert.match(nothingNamed, /--all/);
    const confirm = await fails(['jobs', 'rm', first.id]);
    assert.match(confirm, /Delete job .*--yes/);
    const filterWithoutAll = await fails([
      'jobs',
      'rm',
      first.id,
      '--state',
      'cancelled',
    ]);
    assert.match(filterWithoutAll, /need --all/);
    const partly = await ok([
      'jobs',
      'rm',
      first.id,
      first.id,
      rerun.id,
      '--yes',
    ]);
    assert.match(partly.stdout, /deleted 1 job/);
    assert.match(partly.stdout, /skipped 1: unknown or not finished/);
    const removed = await json([
      'jobs',
      'rm',
      '--all',
      '--state',
      'cancelled',
      '--yes',
    ]);
    assert.equal(removed.deleted, 1);
    const none = await ok(['jobs', 'rm', '--all', '--yes']);
    assert.match(none.stdout, /nothing to delete/);
    await ok(['queue', 'cancel', rerun.id]);
  });

  it('round trips memory JSON and searches the imported copy', async () => {
    const note = { scope: 'shared', title: 'Build', body: 'Run the compiler' };
    const created = await json(['memory', 'create', JSON.stringify(note)]);
    const data = await json(['memory', 'export']);
    await ok(['memory', 'delete', JSON.stringify({ id: created.ids[0] })]);
    await ok(['memory', 'import', JSON.stringify(data)]);
    const result = await json([
      'memory',
      'search',
      JSON.stringify({ search: 'compiler' }),
    ]);
    assert.equal(result.items[0].source, 'import');
    assert.equal(result.items[0].body, note.body);
  });

  it('previews a notes folder and exports pending Markdown', async () => {
    const dir = join(d.home, 'notes');
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(join(dir, 'CLAUDE.md'), '# Testing\nUse fixtures');
    await writeFile(join(dir, 'nested', 'AGENTS.md'), 'Use fixtures');
    await writeFile(join(dir, 'ignored.txt'), 'Skip me');
    const target = '{"scope":"shared"}';
    const preview = await json(['memory', 'preview', target, dir]);
    assert.equal(preview.duplicates, 1);
    const result = await json(['memory', 'import', target, dir]);
    assert.equal(result.ids.length, 1);
    const exported = await ok([
      'memory',
      'export',
      '{"scope":"shared","status":"pending","format":"markdown"}',
    ]);
    assert.equal(exported.stdout.trim(), '# Testing\n\nUse fixtures');
  });

  it('sets and shows the board', async () => {
    await ok(['board', 'set', '## Today\n- shipping the CLI']);
    const board = await json(['board', 'show']);
    assert.match(board.text, /shipping the CLI/);
    const plain = await ok(['board']);
    assert.match(plain.stdout, /shipping the CLI/);
  });
});

it('rejects conflicting pretty log modes before opening a stream', async () => {
  for (const flags of [['--setup'], ['--stderr'], ['--json', '--follow']]) {
    const result = await cli(['jobs', 'logs', 'id', '--pretty', ...flags], {
      env,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /--pretty cannot be combined/u);
  }
});

it('displays sub-jobs and follow-ups in jobs tree', async () => {
  await d.services.projects.create({
    name: 'tree',
    sourceKind: 'path',
    source: '/srv/tree',
  });
  const root = await json(['queue', 'add', 'build', '-p', 'tree']);
  const sub = await json([
    'queue',
    'add',
    'check',
    '-p',
    'tree',
    '--parent',
    root.id,
  ]);
  const follow = await json([
    'queue',
    'add',
    'audit',
    '-p',
    'tree',
    '--follow-up-of',
    root.id,
  ]);
  const rows = await json(['jobs', 'tree', root.id]);
  assert.deepEqual(
    rows.map((/** @type {any} */ r) => r.id),
    [root.id, sub.id, follow.id]
  );
});

it('queues a job that starts after other work has landed', async () => {
  await d.services.projects.create({
    name: 'landing',
    sourceKind: 'path',
    source: '/srv/landing',
  });
  const first = await json(['queue', 'add', 'build', '-p', 'landing']);
  const next = await json([
    'queue',
    'add',
    'document',
    '-p',
    'landing',
    '--after-landed',
    first.id,
  ]);
  assert.equal(next.metadata.startAfter, 'landed');
  const shown = await ok(['queue', 'show', next.id]);
  assert.match(shown.stdout, /waits for:\s+“build” to land/);
  assert.doesNotMatch(shown.stdout, /account hold:.*to land/);
});
