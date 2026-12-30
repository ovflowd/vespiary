import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';

import { createApiServer } from '#api/server.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createLogger } from '#core/logger.mjs';
import { lab, submitAll } from '#git/queue/__tests__/queue-lab.mjs';
import { taskOf, triesOf, workOf } from '#git/queue/entry-work.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import { summary } from '#git/queue/summary.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';

import { compact } from '../commands/merge-queue.mjs';
import { cli } from './fixtures/cli.mjs';

it('changes all failed work with one request', async () => {
  /** @type {object[]} */
  const bodies = [];
  await using http = createServer(async (request, response) => {
    assert.equal(request.url, '/api/v1/merge-queue');
    const parts = [];
    for await (const part of request) {
      parts.push(part);
    }
    bodies.push(JSON.parse(Buffer.concat(parts).toString()));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  for (const action of ['retry-failed', 'remove-failed']) {
    const result = await cli([
      'merge-queue',
      action,
      'demo',
      '--base',
      'main',
      '--url',
      `http://127.0.0.1:${address.port}`,
      '--token',
      'fake-test-token',
    ]);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.deepEqual(bodies, [
    { id: 'demo', action: 'retry-failed', base: 'main' },
    { id: 'demo', action: 'remove-failed', base: 'main' },
  ]);
});

it('explains failures without raw reports', () => {
  const entry = {
    id: 'j',
    priority: 0,
    review: 'r',
    reviewedAt: 0,
    head: 'h',
    depends: [],
    state: 'failed',
  };
  const lane = {
    project: 'p',
    name: 'Demo',
    base: 'main',
    key: 'k',
    terms: 't',
    paused: false,
    entries: [
      { ...entry, reason: 'VespiaryError: INTEGRATED\nEQUIVALENCE: COMPLETE' },
      {
        ...entry,
        reason: 'Error: VespiaryError: conflict',
        overlap: { files: 14, contained: 12 },
      },
    ],
  };
  const [, report, partial] = compact([{ ...lane, entries: summary(lane, 1) }]);
  assert.match(report, /cannot confirm that the target contains it/);
  assert.doesNotMatch(report, /VespiaryError|EQUIVALENCE/);
  assert.equal(
    partial,
    'Blocked · conflict · Mostly on main: 12 of 14 files j'
  );
});

it('summarizes live work without dumping history or check details', () => {
  const lane = {
    project: 'p',
    name: 'Demo',
    base: 'main',
    key: 'k',
    terms: 't',
    paused: false,
    entries: [
      'checking',
      'waiting',
      'waiting',
      'failed',
      'removed',
      'superseded',
      'landed-equivalent',
    ].map((state, i) => ({
      id: `job-${i}`,
      priority: 0,
      review: 'review',
      reviewedAt: 0,
      state,
      head: 'head',
      depends: i === 1 ? ['job-3'] : [],
      reason: i === 3 ? 'conflict' : undefined,
      results: ['x'.repeat(5000)],
    })),
  };
  const lines = compact([{ ...lane, entries: summary(lane, 10) }]);
  assert.deepEqual(lines, [
    'Demo → main · 4 active · 3 retired',
    'In progress · checking job-0',
    'Blocked · after job-3 job-1',
    'queued behind 1 job-2',
    'Blocked · conflict job-3',
  ]);
  lane.entries[0].state = 'landing';
  Object.assign(lane.entries[2], { state: 'checking', stackedOn: 'job-0' });
  const entries = summary(lane, 10);
  assert.equal(entries[2].category, 'Waiting');
  const active = compact([
    { ...lane, entries, landingLock: { owner: 'node' } },
  ]);
  assert.equal(active[1], 'landing: job-0 node');
  assert.equal(active[3], 'queued behind 1 job-2');
  const [stopped] = compact([
    { ...lane, entries, paused: true, pauseReason: 'Base checks failed' },
  ]);
  assert.match(stopped, /^Demo → main \(paused: Base checks failed\) · /);
});

it('shows batch members, the job at work and used tries next to each entry', () => {
  const entry = {
    priority: 0,
    review: 'review',
    reviewedAt: 0,
    head: 'head',
    depends: [],
  };
  const lane = {
    project: 'p',
    name: 'Demo',
    base: 'main',
    key: 'k',
    terms: 't',
    paused: false,
    entries: [
      {
        ...entry,
        id: 'job-0',
        state: 'checking',
        batch: { ids: ['job-0', 'job-1'], opened: 0 },
      },
      {
        ...entry,
        id: 'job-1',
        state: 'checking',
        leader: 'job-0',
        stackedOn: 'job-0',
      },
      {
        ...entry,
        id: 'job-2',
        state: 'repairing',
        gate: { attempts: 1, limit: 2, job: 'job-9' },
      },
      {
        ...entry,
        id: 'job-3',
        state: 'waiting',
        attempt: 2,
        limit: 4,
        retryAt: 20,
        reason: 'Target moved',
      },
    ],
  };
  // A long title must not hide them.
  const workers = new Map([
    [
      'job-9',
      { state: 'running', startedAt: Date.now() - 240000, error: null },
    ],
  ]);
  const rows = summary(lane, 10).map(row => {
    const task = taskOf(lane, row);
    return {
      ...row,
      title: 'x'.repeat(200),
      work: task && workOf(row, task, workers),
      tries: triesOf(lane, row, { maxRepairAttempts: 4 }),
    };
  });
  const lines = compact([{ ...lane, entries: rows }]);
  assert.match(
    lines[1],
    /^In progress · checking · batch 1 of 2 job-0 .*\[batch with job-1\]$/
  );
  assert.match(
    lines[2],
    /^In progress · checking · batch 2 of 2 job-1 .*\[batch with job-0\]$/
  );
  assert.match(
    lines[3],
    /preparing a check repair job-2 .*\[try 1 of 2\] {2}\[Repair running, 4 min · job-9\]$/
  );
  // A repair does not hold up the entries behind it.
  assert.match(lines[4], /^queued behind 1 .* job-3 .*\[try 2 of 4\]$/);
});

it('says why a landing cannot be approved from here', () => {
  const landingDenied =
    'Only an owner, or an admin or developer of the project, can approve landing, on the dashboard with a passkey.';
  const [, line] = compact([
    {
      name: 'demo',
      base: 'main',
      paused: false,
      entries: [
        {
          id: 'job-0',
          state: 'needs decision',
          category: 'Landing',
          status: 'Blocked · needs decision',
          landingDenied,
        },
      ],
    },
  ]);
  assert.equal(line, `Blocked · needs decision job-0  ${landingDenied}`);
});

it('leaves out how long a job runs in its first minute', () => {
  const [, line] = compact([
    {
      name: 'demo',
      base: 'main',
      paused: false,
      entries: [
        {
          id: 'job-0',
          state: 'checking',
          category: 'Landing',
          status: 'In progress',
          work: {
            kind: 'checks',
            job: 'job-9',
            state: 'running',
            text: 'Checks running',
            failed: false,
            since: Date.now() - 20_000,
          },
        },
      ],
    },
  ]);
  assert.equal(line, 'In progress job-0  [Checks running · job-9]');
});

it('reads shadow rules and submits a confirmed retirement with a session', async () => {
  const digest = 'a'.repeat(64);
  /** @type {object[]} */
  const bodies = [];
  await using http = createServer(async (request, response) => {
    assert.equal(request.url, '/api/v1/projects/demo/check-rules');
    if (request.method === 'POST') {
      assert.match(request.headers.cookie ?? '', /fake-session$/);
      assert.equal(request.headers['x-vespiary-key'], 'fake-key');
      const parts = [];
      for await (const part of request) {
        parts.push(part);
      }
      bodies.push(JSON.parse(Buffer.concat(parts).toString()));
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    const rule = {
      kind: 'docs',
      status: 'draft',
      digest,
      match: ['docs/**'],
      selects: ['lint'],
      required: { probes: 26 },
      missing: { probes: 17, jobs: 3, failures: 0 },
      probes: 9,
      misses: [],
      lastProof: { job: 'j', state: 'paused', caught: 9 },
    };
    response.end(JSON.stringify({ rules: [rule] }));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const args = ['merge-queue', 'rules', 'demo'];
  const url = ['--url', `http://127.0.0.1:${address.port}`];
  const result = await cli([...args, ...url, '--token', 'fake-token']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`docs · draft · ${digest}`));
  assert.match(result.stdout, /9 of 26 probes done.*goes on from there/);
  for (const action of ['retire', 'probe']) {
    const done = await cli(
      [...args, action, digest, '--session', '-', ...url],
      { stdin: 'fake-session~fake-key' }
    );
    assert.equal(done.code, 0, done.stderr);
    assert.deepEqual(bodies.shift(), { action, digest });
  }
  const refused = await cli([...args, 'probe', digest, ...url]);
  assert.notEqual(refused.code, 0);
  // The cookie's value alone is not a session.
  const half = await cli([...args, 'probe', digest, '--session', '-', ...url], {
    stdin: 'fake-session',
  });
  assert.notEqual(half.code, 0);
  assert.match(half.stderr, /<cookie>~<key>/);
  assert.doesNotMatch(half.stderr, /fake-session/);
  assert.deepEqual(bodies, []);
});

it('sends an owner session only to the selected dashboard for grants and waiting decisions', async () => {
  const scope = 'a'.repeat(64);
  const review = 'b'.repeat(64);
  /** @type {object[]} */
  const bodies = [];
  await using http = createServer(async (request, response) => {
    assert.match(String(request.headers.cookie), /fake-session/);
    const parts = [];
    for await (const part of request) {
      parts.push(part);
    }
    bodies.push(JSON.parse(Buffer.concat(parts).toString()));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const args = ['--url', `http://127.0.0.1:${address.port}`, '--session', '-'];
  for (const command of [
    [
      'merge-queue',
      'grant',
      'demo',
      '--scope',
      scope,
      '--include-waiting',
      '--review-keys',
      review,
    ],
    ['approvals', 'bulk-decide', 'land', 'ONE', 'TWO'],
    [
      'approvals',
      'bulk-decide',
      'review',
      'ONE',
      'TWO',
      '--review-choice',
      'land',
    ],
  ]) {
    const result = await cli([...command, ...args], {
      stdin: 'fake-session~fake-key\n',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /fake-session/);
  }
  assert.deepEqual(bodies, [
    {
      action: 'grant',
      includeWaiting: true,
      id: 'demo',
      scope,
      reviewKeys: [review],
    },
    { action: 'land', ids: ['ONE', 'TWO'] },
    { action: 'review', ids: ['ONE', 'TWO'], reviewChoice: 'land' },
  ]);
});

it('previews waiting reviews only for the owner who can grant them', async test => {
  await using t = await createTestServices();
  const repo = await lab(t, { approvalMode: 'automatic' });
  const { ctx, p } = repo;
  const { change } = await submitAll(repo, ['change']);
  const lane = await readLane(ctx, p);
  const next = structuredClone(lane);
  next.entries[0].requester = 'person:operator';
  await saveLane(ctx, lane, next);
  await addOwner(t, 'another-owner');

  const config = await loadBootstrapConfig({
    env: { VESPIARY_HOME: t.paths.home },
  });
  const server = await createApiServer({
    ctx: { ...ctx, config, log: createLogger({ level: 'silent' }) },
    modules: createDefaultModules(),
  });
  try {
    const url = await server.app.listen({ host: '127.0.0.1', port: 0 });
    const listing = ['merge-queue', 'ls', '--url', url, '--json'];
    const target = ['--grant-project', p.id, '--base', 'main'];
    await test.test('admin token without --session', async () => {
      const { token } = await t.services.tokens.create({
        label: 'preview-admin',
        role: 'admin',
      });
      const args = [...listing, '--token', token];
      const ordinary = await cli(args);
      assert.equal(ordinary.code, 0, ordinary.stderr);
      assert.equal(ordinary.json()[0].grantPreview, undefined);
      const preview = await cli([...args, ...target]);
      assert.notEqual(preview.code, 0);
      assert.match(
        preview.stderr,
        /Provide --session with an owner passkey session/
      );
      assert.equal(preview.stdout, '');

      const endpoint = new URL('/api/v1/merge-queue', url);
      endpoint.search = new URLSearchParams({
        grantProject: p.id,
        grantBase: 'main',
      }).toString();
      const response = await fetch(endpoint, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 403);
      const body = await response.text();
      assert.match(body, /owner passkey session/);
    });
    for (const { owner, reason } of [
      { owner: 'operator', reason: 'You queued this work.' },
      { owner: 'another-owner', reason: undefined },
    ]) {
      await test.test(owner, async () => {
        await t.services.webSessions.addCredential({
          id: owner,
          userLabel: owner,
          personId: owner,
          publicKey: new Uint8Array([1]),
        });
        const { sessionId } = await t.services.webSessions.create({
          credentialId: owner,
          ttlMs: 3600000,
        });
        const args = ['--url', url, '--session', '-', '--json'];
        const { key } = t.services.webSessions.browserKeys(sessionId);
        const input = { stdin: `${sessionId}~${key}\n` };
        const preview = await cli(
          [...listing, ...target, '--session', '-'],
          input
        );
        assert.equal(preview.code, 0, preview.stderr);
        const [view] = preview.json();
        const [choice] = view.grantPreview.reviews;
        assert.equal(choice.id, change);
        assert.equal(choice.reason, reason);
        assert.ok(!preview.stdout.includes(sessionId));
        assert.ok(!preview.stdout.includes(key));
        const grant = await cli(
          [
            'merge-queue',
            'grant',
            p.id,
            '--scope',
            view.waitingScope,
            '--base',
            'main',
            '--include-waiting',
            ...(reason ? [] : ['--review-keys', choice.key]),
            ...args,
          ],
          input
        );
        assert.equal(grant.code, 0, grant.stderr);
        const saved = await readLane(ctx, p);
        assert.deepEqual(saved.grant?.covered, reason ? [] : [choice.key]);
      });
    }
  } finally {
    await server.close();
  }
});

for (const ref of ['ONE', 'one', 'ap_0123456789abcdefghjkmn']) {
  it(`confirms approval ${ref} with the canonical short reference`, async () => {
    const path = `/api/v1/approvals/${ref}`;
    /** @type {[string|undefined,string|undefined][]} */
    const calls = [];
    await using http = createServer(async (request, response) => {
      assert.match(String(request.headers.cookie), /fake-session/);
      calls.push([request.method, request.url]);
      response.writeHead(200, { 'content-type': 'application/json' });
      if (request.method === 'POST') {
        const parts = [];
        for await (const part of request) {
          parts.push(part);
        }
        assert.deepEqual(JSON.parse(Buffer.concat(parts).toString()), {
          reviewChoice: 'land',
          confirm: 'ONE',
        });
      }
      response.end('{"ref":"ONE","summary":"Review needs a decision"}');
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    assert.ok(address && typeof address === 'object');
    const result = await cli(
      [
        'approvals',
        'approve',
        ref,
        '--land-as-is',
        '--url',
        `http://127.0.0.1:${address.port}`,
        '--session',
        '-',
      ],
      { stdin: 'fake-session~fake-key\n' }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /fake-session/);
    assert.deepEqual(calls, [
      ['GET', path],
      ['POST', `${path}/approve`],
    ]);
  });
}
