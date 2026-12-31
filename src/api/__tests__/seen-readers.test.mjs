/** @import { TestDaemon } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { compactTests } from '#executor/check-report.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { connect, ok, toolNames } from '#test/mcp-client.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

/** Only a runner's word names this test. */
const NAME = 'shows the discount';
const SHA = 'c'.repeat(40);
/** Of the names of all its tests, which few names would let somebody guess. */
const DIGEST = '9'.repeat(64);
const REPORTED = 'e'.repeat(40);
const checkRuns = [
  {
    index: 0,
    command: '["npm","test"]',
    durationMs: 1000,
    code: 1,
    reason: 'exit',
    seen: {
      format: /** @type {const} */ ('node'),
      ran: 3,
      failed: 1,
      flaky: 0,
      names: DIGEST,
      tests: [
        {
          id: 'a'.repeat(64),
          file: 'cart.test.mjs',
          name: NAME,
          result: /** @type {const} */ ('failed'),
        },
      ],
    },
  },
];

describe('who reads what a runner printed about its tests', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {string} */
  let id;
  /** @param {string} path
   * @param {Record<string,string>} headers
   * @param {unknown} [body]
   * @returns {Promise<string>} The answer */
  const send = async (path, headers, body) => {
    const response = await d.httpFetch(`/api/v1${path}`, {
      ...(body !== undefined && {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      headers: { ...headers, 'content-type': 'application/json' },
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text;
  };
  /** @param {any} input
   * @returns {Promise<{token:string,headers:Record<string,string>}>} */
  const tokenOf = async input => {
    const { token } = await d.services.tokens.create(input);
    return { token, headers: { authorization: `Bearer ${token}` } };
  };

  before(async () => {
    d = await startTestDaemon({
      modules: routeModules(),
      queue: { backoffMs: () => 0 },
    });
    await createProject(d.services, 'demo');
    ({ id } = await d.services.queue.enqueue(
      { project: 'demo', title: 'work', prompt: 'x' },
      { by: 'person:a' }
    ));
    const lease = await d.services.queue.lease({ nodeId: 'node' });
    await d.services.queue.fail(id, String(lease?.leaseToken), {
      error: 'red',
      retryable: false,
      checkRuns,
    });
    // The same, on a commit that is on the branch.
    const checks = [['npm', 'test']];
    const { id: check } = await d.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Check',
        prompt: 'x',
        mode: 'ro',
        baseRef: SHA,
        metadata: { checks },
      },
      { by: 'merge-queue' }
    );
    const held = await d.services.queue.lease({ nodeId: 'node' });
    const job = await d.services.queue.complete(
      check,
      String(held?.leaseToken),
      {
        metadata: {
          checkRuns,
          baseCommit: SHA,
          mergeReport: [`1-${'b'.repeat(64)}`],
        },
      }
    );
    await d.services.checkHistory.countLanded(job, 'main', [SHA]);
    // A report says that one test failed and passed on a commit.
    for (const status of /** @type {const} */ (['failed', 'passed'])) {
      await d.services.queue.enqueue(
        {
          project: 'demo',
          title: 'Check',
          prompt: 'x',
          mode: 'ro',
          baseRef: REPORTED,
          metadata: { checks },
        },
        { by: 'merge-queue' }
      );
      const next = await d.services.queue.lease({ nodeId: 'node' });
      const report = compactTests([
        {
          id: 'f'.repeat(64),
          file: 'total.test.mjs',
          name: 'keeps the total',
          status,
          ...(status === 'failed' && { message: 'b'.repeat(64) }),
        },
      ]);
      const code = Number(status === 'failed');
      const ran = { ...checkRuns[0], code, seen: undefined, compact: report };
      const done = await d.services.queue.complete(
        String(next?.id),
        String(next?.leaseToken),
        {
          metadata: {
            checkRuns: [ran],
            baseCommit: REPORTED,
            mergeReport: [code ? `1-${'b'.repeat(64)}` : 'ok'],
          },
        }
      );
      await d.services.checkHistory.countLanded(done, 'main', [REPORTED]);
    }
  });
  after(() => d.stop());

  it('a person does, in a session', async () => {
    const olga = await d.services.people.create({
      name: 'Olga',
      roles: ['owner'],
    });
    const { headers } = await signIn(d, olga.id);
    for (const path of [`/jobs/${id}`, '/jobs', '/projects/demo/checks']) {
      const text = await send(path, headers);
      assert.ok(text.includes(NAME), path);
    }
    const checks = await send('/projects/demo/checks', headers);
    assert.ok(checks.includes('"flakedAt"'), 'and when a test last flaked');
    assert.ok(!checks.includes(DIGEST), 'no page gets the digest');
  });

  it('no token without a person does, over REST or MCP', async () => {
    for (const role of ['admin', 'orchestrator', 'observer', 'operator']) {
      const { token, headers } = await tokenOf({ label: role, role });
      const paths = [`/jobs/${id}`, '/jobs', `/jobs?ids=${id}&view=full`];
      for (const path of paths) {
        const text = await send(path, headers);
        assert.ok(text.includes(id));
        assert.ok(!text.includes(NAME), `${role} ${path}`);
        assert.ok(!text.includes('"seen"'), `${role} ${path}`);
        assert.ok(!text.includes(DIGEST), `${role} ${path}`);
      }
      const client = await connect(d.url, token);
      const checks = await send('/projects/demo/checks', headers);
      assert.ok(checks.includes('npm test') && !checks.includes(NAME), role);
      assert.ok(!checks.includes('flakedAt') && !checks.includes(DIGEST), role);
      const known = await toolNames(client);
      const tools = Object.entries({
        job_get: { id },
        jobs_list: {},
        jobs_unacked: {},
        get_live_status: {},
      }).filter(([tool]) => known.includes(tool));
      assert.ok(tools.length > 1, role);
      for (const [tool, args] of tools) {
        const answer = await ok(client, tool, args);
        assert.ok(!JSON.stringify(answer).includes(NAME), `${role} ${tool}`);
      }
      await client.close();
    }
  });

  it('the agent of the job does not', async () => {
    const { token, headers } = await tokenOf({
      label: 'agent',
      role: 'agent',
      scope: `job:${id}`,
    });
    const text = await send(`/jobs/${id}`, headers);
    assert.ok(text.includes('"checkRuns"'), 'the rest stays');
    assert.ok(!text.includes(NAME));
    const client = await connect(d.url, token);
    for (const tool of ['job_get', 'job_result']) {
      const answer = await ok(client, tool, { id });
      assert.ok(!JSON.stringify(answer).includes(NAME), tool);
    }
    await client.close();
  });

  it('a node does not, also of an attempt before', async () => {
    const { headers } = await tokenOf({ label: 'sat', role: 'node' });
    await send('/cluster/join', headers, {
      nodeId: 'n_seen',
      name: 'sat-seen',
      labels: [],
      capacity: 5,
      version: VERSION,
    });
    const work = await d.services.queue.enqueue(
      { project: 'demo', title: 'again', prompt: 'x', maxAttempts: 2 },
      { by: 'person:a' }
    );
    for (const attempt of [1, 2]) {
      const leased = await send('/cluster/lease', headers, {});
      const held = await send('/cluster/leased', headers);
      const { job } = JSON.parse(leased);
      assert.equal(job.id, work.id);
      const lease = { jobId: job.id, leaseToken: job.leaseToken };
      const running = await send('/cluster/running', headers, lease);
      const ended = await send('/cluster/fail', headers, {
        ...lease,
        error: 'red',
        checkRuns,
      });
      for (const text of [leased, held, running, ended]) {
        assert.ok(!text.includes(NAME), `attempt ${attempt}`);
      }
    }
    const stored = await d.services.jobs.get(work.id);
    assert.deepEqual(stored.metadata.checkRuns, checkRuns);
  });
});
