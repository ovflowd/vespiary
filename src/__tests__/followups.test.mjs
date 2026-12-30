import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createMcpModule } from '#mcp/index.mjs';
import { fingerprint } from '#src/review/contract.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { call, connect } from './fixtures/mcp-client.mjs';
import { finding, finish, head, report } from './fixtures/review.mjs';

/** @import { Project } from '#services/models.d.ts' */
/**
 * @import {
 *   AdminRequestInit,
 *   TestDaemon,
 *   TestServices,
 * } from '#test/types.d.ts'
 */
/** @import {Finding} from '#src/review/contract.mjs' */

/** @param {string} symbol - Place
 * @param {Partial<Finding>} [values] - Differences
 * @returns {Finding}
 */
const outside = (symbol, values) => {
  const item = finding({
    class: 'logic',
    severity: 'medium',
    blocking: false,
    origin: 'out-of-scope',
    location: { ...finding().location, symbol },
    ...values,
  });
  return { ...item, id: fingerprint(item) };
};

/**
 * @param {TestDaemon} d - Daemon with one reviewed project
 * @returns {Promise<Project>}
 */
async function review(d) {
  const { projects, queue, reviews } = d.services;
  const t = /** @type {TestServices} */ (
    /** @type {unknown} */ ({ services: d.services })
  );
  const project = await createProject(d.services);
  await createProject(d.services, 'other');
  await projects.update(project.id, {
    providerOverrides: { review: { convergence: 'converge' } },
  });
  await queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'edit', branch: 'topic' },
    { by: 'tester' }
  );
  await finish(t, 'done', { commit: head });
  await reviews.tick();
  await finish(
    t,
    report(head, [
      outside('a'),
      outside('b'),
      outside('urgent', { class: 'access-control', severity: 'high' }),
      outside('check', { class: 'failing-check' }),
    ])
  );
  await reviews.tick();
  return project;
}

it('counts only what needs a person and serves each part of the list', async () => {
  await using d = await startTestDaemon();
  const project = await review(d);
  /** @param {string} path - API route
   * @param {AdminRequestInit} [init] - Request
   * @returns {ReturnType<typeof expectJson>}
   */
  const api = async (path, init) => {
    const response = await d.adminFetch(`/api/v1${path}`, init);
    return expectJson(response, 200);
  };
  const status = await api('/status');
  assert.deepEqual(status.followups, { person: 1, agents: 2 });
  const metrics = await api('/review/metrics');
  assert.equal(metrics.followUpCount, 1);
  for (const [audience, symbols] of /** @type {const} */ ([
    ['person', ['urgent']],
    ['agents', ['a', 'b']],
    ['checks', ['check']],
  ])) {
    const page = await api(`/followups?grouped=page&for=${audience}`);
    assert.deepEqual(
      page.items
        .map((/** @type {any} */ item) => item.finding.location.symbol)
        .toSorted(),
      symbols
    );
    assert.deepEqual(page.open, { person: 1, agents: 2 });
    assert.deepEqual(page.cleanUps, [
      { projectId: project.id, project: 'demo', open: 2, jobId: null },
    ]);
    assert.equal(page.review.autoCleanUp, false);
  }
  const { projects } = await api('/projects');
  assert.deepEqual(
    projects.map((/** @type {any} */ item) => [item.name, item.knownChecks]),
    [
      ['demo', 1],
      ['other', undefined],
    ]
  );

  const { jobId, count } = await api('/followups/clean-up', {
    method: 'POST',
    body: { project: 'demo' },
  });
  assert.equal(count, 2);
  const after = await api('/followups?grouped=page&for=agents');
  assert.deepEqual(after.cleanUps, [
    { projectId: project.id, project: 'demo', open: 0, jobId },
  ]);
  for (const [name, code] of /** @type {const} */ ([
    ['demo', 409],
    ['other', 409],
    ['missing', 404],
  ])) {
    const refused = await d.adminFetch('/api/v1/followups/clean-up', {
      method: 'POST',
      body: { project: name },
    });
    assert.equal(refused.status, code, name);
  }
});

it('lets the orchestrator start a clean-up, held while a runner asks for work', async () => {
  await using d = await startTestDaemon({ modules: [createMcpModule()] });
  await review(d);
  const { tokens, runners, approvals, jobs } = d.services;
  const pool = await runners.addPool({
    node: d.daemon.ctx.nodeId,
    kind: 'claude',
    name: 'pool',
    instances: 1,
  });
  /** @param {'orchestrator'|'runner'} role - Caller
   * @param {string} [scope] - Its slot
   * @returns {ReturnType<typeof connect>}
   */
  const client = async (role, scope) => {
    const created = await tokens.create({ label: role, role, scope });
    return connect(d.url, created.token);
  };
  const orchestrator = await client('orchestrator');
  const runner = await client('runner', `runner:${pool.id}/1`);
  try {
    const listed = await call(orchestrator, 'followups_list', {
      for: 'person',
    });
    assert.match(listed.text, /1 need the owner, 2 are for agents/);
    assert.match(
      listed.text,
      /access-control, reported 1x\.\n> In src\/feature\.mjs#urgent/
    );
    const missing = await call(orchestrator, 'followups_clean_up', {
      project: 'nowhere',
    });
    assert.equal(missing.isError, true);
    const denied = await call(runner, 'followups_clean_up', {
      project: 'demo',
    });
    assert.equal(denied.isError, true);

    await call(runner, 'post_request', { title: 'clean', text: 'please' });
    const held = await call(orchestrator, 'followups_clean_up', {
      project: 'demo',
    });
    assert.equal(held.isError, false, held.text);
    assert.match(held.text, /until a human approves/);
    const job = await jobs.get(held.data.jobId);
    assert.equal(job.state, 'parked');
    const approval = await approvals.get(held.data.approvalRef);
    assert.equal(approval.jobId, job.id);
    const again = await call(orchestrator, 'followups_clean_up', {
      project: 'demo',
    });
    assert.match(again.text, /already running/);
  } finally {
    await orchestrator.close();
    await runner.close();
  }
});

it('lists and dismisses pending loops while review autopilot is paused', async () => {
  await using d = await startTestDaemon();
  const { queue, settings, reviews, jobs, tokens } = d.services;
  const project = await createProject(d.services);
  /**
   * @param {string} branch - Separate work to review
   * @returns {Promise<string>}
   */
  async function complete(branch) {
    const job = await queue.enqueue(
      { project: project.id, title: branch, prompt: 'edit', branch },
      { by: 'tester' }
    );
    const lease = await queue.lease({ nodeId: 'node' });
    assert.equal(lease?.id, job.id);
    await queue.complete(job.id, lease.leaseToken, {
      metadata: { commit: head },
    });
    return job.id;
  }
  const active = await complete('active');
  await reviews.tick();
  await settings.update('swarm', { review: { paused: true } });
  const first = await complete('first');
  const second = await complete('second');
  const third = await complete('third');
  const metrics = await d.adminFetch('/api/v1/review/metrics');
  const { items, paused, stuck } = await expectJson(metrics, 200);
  assert.equal(paused, true);
  assert.equal(stuck, 0);
  assert.deepEqual(
    items
      .filter((/** @type {any} */ item) => item.dismissible)
      .map((/** @type {any} */ item) => item.id)
      .toSorted(),
    [first, second, third].toSorted()
  );

  /**
   * @param {string} id - Original job
   * @returns {Promise<Response>}
   */
  const dismiss = id =>
    d.adminFetch(`/api/v1/jobs/${id}/review-loop`, {
      method: 'POST',
      body: { action: 'dismiss' },
    });
  const path = '/api/v1/review/loops/dismiss';
  const body = { ids: [first, second, second, third, active] };
  const { token } = await tokens.create({ role: 'observer', label: 'reader' });
  const denied = await d.httpFetch(path, {
    token,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(denied.status, 403);
  const single = await dismiss(first);
  await expectJson(single, 200);
  const bulk = await d.adminFetch(path, { method: 'POST', body });
  const result = await expectJson(bulk, 200);
  assert.deepEqual(result, {
    dismissed: [second, third],
    skipped: [first, active],
  });
  const activeJob = await jobs.get(active);
  assert.equal(activeJob.autopilot?.status, 'reviewing');
  const later = await complete('later');
  await settings.update('swarm', { review: { paused: false } });
  const resumed = await dismiss(later);
  assert.equal(resumed.status, 409);
  await reviews.tick();
  for (const id of [first, second, third]) {
    const job = await jobs.get(id);
    assert.equal(job.autopilot?.status, 'stopped');
  }
  const laterJob = await jobs.get(later);
  assert.equal(laterJob.autopilot?.status, 'reviewing');
  const entries = await d.services.audit.list({ action: 'review.dismiss' });
  assert.deepEqual(
    entries.map(entry => entry.target).toSorted(),
    [first, second, third].toSorted()
  );
});
