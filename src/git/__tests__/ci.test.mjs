import assert from 'node:assert/strict';
import { it } from 'node:test';

import { jobWithCi } from '#services/ci.mjs';
import { notifications } from '#services/notifications.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';

import { excerpt } from '../ci/client.mjs';
import { poll } from '../ci/observer.mjs';
import { hostDeps } from '../host-deps.mjs';
import { createGitModule } from '../index.mjs';

/** @import {Services} from '#services/types.d.ts' */
/** @import {FetchLike} from '../types.d.ts' */

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const secret = 'test-account-credential';
const log = [
  '2026-01-01T10:00:00Z before',
  '2026-01-01T10:00:02Z test failed ghp_aFakeGitHubToken',
  `2026-01-01T10:00:03Z ${secret}`,
  '2026-01-01T10:00:04Z API_KEY=hidden',
  '2026-01-01T10:00:10Z after',
].join('\n');
const step = {
  name: 'Unit tests',
  conclusion: 'failure',
  started_at: '2026-01-01T10:00:01Z',
  completed_at: '2026-01-01T10:00:05Z',
};

/** @param {Services} services - Fixture */
async function setup(services) {
  await services.git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret,
    isDefault: true,
  });
  return services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
  });
}

/** An API with a movable head and independently controlled response codes. */
function fake() {
  const state = {
    sha: a,
    status: 'queued',
    conclusion: '',
    empty: false,
    code: 200,
    calls: 0,
    runs: 0,
    conditional: 0,
  };
  /** @type {FetchLike} */
  const fetch = async (url, init) => {
    if (url === 'https://logs.blob.core.windows.net/test') {
      assert.equal(init?.headers?.authorization, undefined);
      return new Response(log);
    }
    assert.equal(init?.headers?.authorization, `Bearer ${secret}`);
    assert.equal(init?.redirect, 'manual');
    state.calls++;
    const { sha, status, conclusion, code } = state;
    const response = other(url, { code, sha, conclusion });
    if (response) {
      return response;
    }
    assert.ok(url.includes(`head_sha=${sha}`));
    state.runs++;
    const etag = JSON.stringify(status + conclusion);
    if (init?.headers?.['if-none-match'] === etag) {
      state.conditional++;
      return new Response(null, { status: 304 });
    }
    const run = {
      name: 'Build',
      id: sha === a ? 1 : 2,
      status,
      conclusion,
      head_sha: sha,
      html_url: 'javascript:bad()',
    };
    return Response.json(
      { workflow_runs: state.empty ? [] : [run] },
      { headers: { etag } }
    );
  };
  return { fetch, state };
}

/** @param {Services} s - Services
 * @param {string[]|null} [projectIds] - Visibility */
async function inbox(s, projectIds = null) {
  const page = await notifications(
    s,
    { admin: false, owner: 'member', projectIds },
    0,
    { cursor: 0, limit: 100 }
  );
  return page.items.filter(row => row.kind === 'ci');
}

/** @param {Services} services - Services
 * @param {string} id - Project */
async function main(services, id) {
  const mains = await services.ci.mains();
  return mains.get(id);
}

it('observes a pushed job by SHA, backs off on 304 and stops on success', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  const job = await s.queue.enqueue(
    { project: p.id, title: 'Build', prompt: 'Build' },
    { by: 'test' }
  );
  const lease = await s.queue.lease({ nodeId: 'n1' });
  assert.ok(lease);
  const done = await s.queue.complete(job.id, lease.leaseToken, {
    metadata: { pushed: true, commit: a },
  });
  const owner = await jobWithCi(s, done, true);
  const member = await jobWithCi(s, done, false);
  assert.ok('ciRefresh' in owner && owner.ciRefresh);
  assert.ok(!('ciRefresh' in member));
  await poll(ctx);
  const [queued] = await s.ci.decorate([done]);
  assert.equal(queued.ci?.state, 'queued');
  clock.advance(14999);
  await poll(ctx);
  assert.equal(state.runs, 1);
  clock.advance(1);
  state.status = 'in_progress';
  await poll(ctx);
  const [running] = await s.ci.decorate([done]);
  assert.equal(running.ci?.state, 'running');
  clock.advance(60000);
  await poll(ctx);
  assert.equal(state.conditional, 1);
  clock.advance(300000);
  state.status = 'completed';
  state.conclusion = 'success';
  await poll(ctx);
  const [passed] = await s.ci.decorate([done]);
  assert.equal(passed.ci?.state, 'passing');
  clock.advance(7200000);
  await poll(ctx);
  assert.equal(state.runs, 4);
  const notices = await inbox(s);
  assert.deepEqual(notices, []);
});

it('tracks a force push, keeps one scoped notice until recovery and records failed steps', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  await poll(ctx, true);
  clock.advance(15000);
  Object.assign(state, { sha: b, status: 'completed', conclusion: 'failure' });
  await poll(ctx);
  const snapshot = await main(s, p.id);
  assert.equal(snapshot?.current?.sha, b);
  assert.equal(snapshot?.current?.runs[0].failures[0].steps[0].name, step.name);
  const hidden = await inbox(s, []);
  assert.deepEqual(hidden, []);
  const notices = await inbox(s, [p.id]);
  assert.equal(notices.length, 1);
  assert.match(notices[0].title, /CI red on main since b+: Build \/ Linux/);
  assert.equal(
    notices[0].ci?.url,
    'https://github.com/acme/demo/actions/runs/2'
  );
  await s.ci.schedule(p.id);
  await poll(ctx);
  const again = await inbox(s);
  assert.deepEqual(again, notices);
  clock.advance(300000);
  await poll(ctx);
  assert.equal(state.runs, 3);
  state.sha = a;
  state.conclusion = 'success';
  clock.advance(300000);
  await poll(ctx);
  const recovered = await inbox(s);
  assert.deepEqual(recovered, []);
  const green = await main(s, p.id);
  assert.equal(green?.green, a);
  assert.equal(green?.history?.length, 2);
});

it('respects both rate headers and stops on missing scope until manual refresh', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  state.code = 429;
  await poll(ctx, true);
  clock.advance(100000);
  await s.ci.schedule(p.id);
  await poll(ctx);
  assert.equal(state.calls, 1);
  clock.advance(20000);
  state.code = 403;
  await poll(ctx);
  const denied = await main(s, p.id);
  assert.match(denied?.problem ?? '', /needs Actions: read/);
  clock.advance(7200000);
  await poll(ctx, true);
  assert.equal(state.calls, 2);
  state.code = 200;
  state.empty = true;
  await s.ci.schedule(p.id);
  await poll(ctx);
  const absent = await main(s, p.id);
  assert.equal(absent?.current?.state, 'none');
  assert.equal(absent?.problem, undefined);
  clock.advance(300000);
  await poll(ctx);
  assert.equal(state.runs, 1);
});

it('stops after two hours and ignores cancelled or unselected workflows', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const p = await setup(s);
  const { fetch, state } = fake();
  const ctx = { services: s, host: hostDeps(t, { fetch }) };
  await poll(ctx, true);
  clock.advance(7200000);
  await poll(ctx);
  assert.equal(state.runs, 1);
  state.status = 'completed';
  state.conclusion = 'cancelled';
  await s.ci.schedule(p.id);
  await poll(ctx);
  const cancelled = await main(s, p.id);
  assert.equal(cancelled?.current?.state, 'cancelled');
  await s.projects.update(p.id, {
    providerOverrides: { ci: { workflows: ['Lint'] } },
  });
  await poll(ctx, true);
  const filtered = await main(s, p.id);
  assert.equal(filtered?.current?.state, 'none');
  const notices = await inbox(s);
  assert.deepEqual(notices, []);
});

it('scrubs tokens before clipping log text', () => {
  const text = excerpt(log, { id: 7, name: 'Build', steps: [] }, secret);
  assert.match(text, /test failed \[redacted\]/);
  assert.doesNotMatch(text, /ghp_|hidden|credential/);
  assert.ok(
    excerpt('x'.repeat(10000), { id: 7, name: 'test', steps: [] }, secret)
      .length <= 4000
  );
});

it('verifies the live tip and queues an audited normal job with scrubbed evidence', async () => {
  const { fetch, state } = fake();
  await using d = await startTestDaemon({
    modules: [createGitModule({ fetch })],
  });
  const p = await setup(d.services);
  const ctx = { services: d.services, host: hostDeps(d.daemon.ctx, { fetch }) };
  Object.assign(state, { status: 'completed', conclusion: 'success' });
  await poll(ctx, true);
  const path = '/api/v1/projects/demo/ci/';
  const refresh = await d.adminFetch(`${path}refresh`, {
    method: 'POST',
    body: {},
  });
  await expectJson(refresh, 200);
  Object.assign(state, { sha: b, conclusion: 'failure' });
  await poll(ctx);
  const request = { method: 'POST', body: { sha: b } };
  const response = await d.adminFetch(`${path}fix`, request);
  const job = await expectJson(response, 201);
  assert.equal(job.mode, 'rw');
  assert.equal(job.baseRef, 'main');
  assert.equal(job.projectId, p.id);
  for (const field of [
    a,
    b,
    'regression test',
    'Unit tests',
    'Linux',
    'test failed',
    '+ changed',
    '[redacted]',
  ]) {
    assert.ok(job.prompt.includes(field), field);
  }
  assert.doesNotMatch(
    job.prompt,
    /ghp_|github_pat_|credential|hidden|before|after/
  );
  const audit = await d.services.audit.list({ action: 'ci.fix' });
  assert.equal(audit[0].target, job.id);
  state.sha = a;
  const moved = await d.adminFetch(`${path}fix`, request);
  await expectJson(moved, 409);
});

/** @param {string} url - Request
 * @param {{code:number,sha:string,conclusion:string}} data - Fake host state */
function other(url, { code, sha, conclusion }) {
  if (code === 429) {
    return new Response(null, {
      status: 429,
      headers: {
        'retry-after': '90',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Date.UTC(2026, 0, 1) / 1000 + 120),
      },
    });
  }
  if (code !== 200) {
    return new Response(null, { status: code });
  }
  if (url.endsWith('/branches/main')) {
    return Response.json({ commit: { sha } });
  }
  if (url.includes('runs?branch=')) {
    return Response.json({ workflow_runs: [] });
  }
  if (url.includes('check-runs')) {
    return Response.json({ check_runs: [] });
  }
  if (url.includes('/jobs?')) {
    return Response.json({
      jobs: [{ id: 7, name: 'Linux', conclusion, steps: [step] }],
    });
  }
  if (url.endsWith('/jobs/7/logs')) {
    return Response.redirect('https://logs.blob.core.windows.net/test', 302);
  }
  if (url.includes('/compare/')) {
    return Response.json({
      files: [{ filename: 'app.mjs', patch: '+ changed github_pat_fake' }],
    });
  }
}
