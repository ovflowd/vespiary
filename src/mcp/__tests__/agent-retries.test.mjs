/** @import { TestDaemon } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { call } from '#test/mcp-client.mjs';

import { setupMcp } from './mcp-helpers.mjs';

describe('running failed work again', () => {
  /** @type {TestDaemon} */
  let d;
  const { clients, tokens } = setupMcp(daemon => (d = daemon));

  /** @returns {Promise<string>} A queued job */
  const queued = async () => {
    const job = await d.services.queue.enqueue(
      { project: 'demo', title: 'broken', prompt: 'p', maxAttempts: 1 },
      { by: 'test' }
    );
    return job.id;
  };

  /** Run the next job and let it fail.
   * @returns {Promise<string>} Its id */
  const fail = async () => {
    const job = await d.services.queue.lease({
      nodeId: d.daemon.ctx.nodeId,
    });
    assert.ok(job);
    await d.services.queue.fail(job.id, job.leaseToken, {
      error: 'exit 1',
      retryable: false,
    });
    return job.id;
  };

  /** @param {string} id - Job
   * @returns {Promise<number>} Alerts that Vespiary stopped running it again */
  const told = async id => {
    const events = await d.services.eventsLog.list({ types: ['alert'] });
    return events.filter(
      ({ data }) => data.kind === 'job.tries' && data.jobId === id
    ).length;
  };

  /** Call the HTTP API as the orchestrator.
   * @param {string} path - Below the API root
   * @param {object} [body] - What to send
   * @returns {Promise<number>} The status */
  const post = async (/** @type {string} */ path, body = {}) => {
    const response = await fetch(`${d.url}/api/v1${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.orchestrator}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    await response.body?.cancel();
    return response.status;
  };

  /** Queue a job as the orchestrator that starts from a branch.
   * @param {string|null} branch - Named as `base_ref`
   * @returns {ReturnType<typeof call>} The answer */
  const startFrom = branch =>
    call(clients.orchestrator, 'queue_enqueue', {
      project: 'demo',
      title: 'go on',
      prompt: 'p',
      max_attempts: 1,
      base_ref: branch,
    });

  it('lets the orchestrator try twice, then tells the owner once', async () => {
    const id = await queued();
    await fail();
    for (const tool of ['job_retry', 'job_run_again']) {
      const again = await call(clients.orchestrator, tool, { id });
      assert.equal(again.isError, false, again.text);
      // job_run_again of a job without attempts left queues a copy of it.
      await fail();
    }
    for (const tool of [
      'job_retry',
      'job_rerun',
      'job_run_again',
      'queue_resume',
    ]) {
      const refused = await call(clients.orchestrator, tool, { id });
      assert.equal(refused.isError, true, `${tool}: ${refused.text}`);
      assert.match(refused.text, /a person decides/);
    }
    const alerts = await told(id);
    assert.equal(alerts, 1);
    const left = await d.services.queue.list({ state: 'queued' });
    assert.deepEqual(left, []);

    // A person is not limited.
    const person = await d.services.queue.retry(id, { by: 'admin' });
    assert.equal(person.state, 'queued');
    await d.services.queue.cancel(id, { by: 'admin' });
  });

  it('counts copies of the same work together', async () => {
    let id = await queued();
    await fail();
    for (let i = 0; i < 2; i++) {
      const copy = await call(clients.orchestrator, 'job_rerun', { id });
      assert.equal(copy.isError, false, copy.text);
      id = copy.data.job.id;
      await fail();
    }
    const refused = await call(clients.orchestrator, 'job_rerun', { id });
    assert.equal(refused.isError, true, refused.text);
  });

  it('leaves a person’s hold alone across all orchestrator controls', async () => {
    const id = await queued();
    await d.services.queue.park(id, { by: 'cli' });
    for (const tool of ['queue_resume', 'job_retry', 'job_run_again']) {
      const result = await call(clients.orchestrator, tool, { id });
      assert.equal(result.isError, true, tool);
    }
    const status = await post(`/jobs/${id}/run-again`);
    assert.equal(status, 409);
    await d.services.queue.cancel(id, { by: 'cli' });
  });

  it('does not count holding back and releasing a job that has not failed', async () => {
    const id = await queued();
    for (let i = 0; i < 4; i++) {
      const hold = await call(clients.orchestrator, 'queue_park', { id });
      assert.equal(hold.isError, false, hold.text);
      const released = await call(clients.orchestrator, 'job_run_again', {
        id,
      });
      assert.equal(released.isError, false, released.text);
    }
    await d.services.queue.cancel(id, { by: 'test' });
  });

  it('counts a new job that redoes the failed work, not one that reads it', async () => {
    const id = await queued();
    await fail();
    const enqueue = (/** @type {object} */ extra) =>
      call(clients.orchestrator, 'queue_enqueue', {
        project: 'demo',
        title: 'fix it',
        prompt: 'p',
        parent_id: id,
        max_attempts: 1,
        ...extra,
      });
    for (let i = 0; i < 2; i++) {
      const redo = await enqueue({});
      assert.equal(redo.isError, false, redo.text);
      await fail();
    }
    const refused = await enqueue({});
    assert.equal(refused.isError, true, refused.text);
    const split = await call(clients.orchestrator, 'job_split', {
      job: id,
      parts: [{ title: 'half', prompt: 'p' }],
    });
    assert.equal(split.isError, true, split.text);
    for (const extra of [{ mode: 'ro' }, { kind: 'review' }]) {
      const look = await enqueue(extra);
      assert.equal(look.isError, false, look.text);
      await d.services.queue.cancel(look.data.job.id, { by: 'test' });
    }
  });

  it('holds the orchestrator to the same count over HTTP', async () => {
    const id = await queued();
    await fail();
    // Retry and resume are not open to it here at all.
    for (const action of ['run-again', 'run-again']) {
      const status = await post(`/jobs/${id}/${action}`);
      assert.equal(status, 200, action);
      await fail();
    }
    for (const [action, expected] of /** @type {const} */ ([
      ['retry', 403],
      ['resume', 403],
      ['run-again', 409],
      ['rerun', 409],
    ])) {
      const status = await post(`/jobs/${id}/${action}`);
      assert.equal(status, expected, action);
    }
    const redo = { project: 'demo', title: 'again', prompt: 'p' };
    for (const link of [{ parentId: id }, { parent: id }]) {
      const status = await post('/queue', { ...redo, ...link });
      assert.equal(status, 409, Object.keys(link)[0]);
    }
  });

  it('counts a new job that continues the failed branch by name', async () => {
    const first = await d.services.queue.enqueue(
      {
        project: 'demo',
        title: 'broken',
        prompt: 'p',
        branch: 'work/named',
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    await fail();
    // Each redo names the branch of the latest job that had it.
    let branch = first.branch;
    for (let i = 0; i < 2; i++) {
      const redo = await startFrom(branch);
      assert.equal(redo.isError, false, redo.text);
      await fail();
      const job = await d.services.jobs.get(redo.data.job.id);
      branch = job.branch ?? branch;
    }
    const refused = await startFrom(branch);
    assert.equal(refused.isError, true, refused.text);
    assert.match(refused.text, /a person decides/);
  });
});
