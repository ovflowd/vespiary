import assert from 'node:assert/strict';
import { it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { createClusterModule } from '../index.mjs';
import { createNodeToken } from './node-token.mjs';

it('a failed job of a satellite settles whatever its slow tests look like', async t => {
  const primary = await startTestDaemon({ modules: [createClusterModule()] });
  t.after(() => primary.stop());
  await createProject(primary.services, 'demo');
  const { token } = await createNodeToken(primary, 'sat');
  /** @param {string} path - Cluster route
   * @param {unknown} body - What the node sends
   * @returns {Promise<any>} The answer */
  const call = async (path, body) => {
    const response = await fetch(`${primary.url}/api/v1${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    return answer;
  };
  await call('/cluster/join', {
    nodeId: 'n_slow',
    name: 'sat-slow',
    labels: [],
    capacity: 20,
    version: VERSION,
  });
  const test = {
    id: 'a'.repeat(64),
    file: 'a.test.mjs',
    name: 'slow',
    durationMs: 31_000,
  };
  for (const slow of [
    [test],
    Array.from({ length: 6 }, () => ({ ...test })),
    [{ ...test, name: '' }],
    [{ ...test, durationMs: 1.5 }],
    'later',
  ]) {
    await primary.services.queue.enqueue(
      { project: 'demo', title: 'work', prompt: 'edit' },
      { by: 'person:a' }
    );
    const { job } = await call('/cluster/lease', {});
    await call('/cluster/fail', {
      jobId: job.id,
      leaseToken: job.leaseToken,
      error: 'blocked: gate failing',
      retryable: false,
      checkRuns: [
        {
          index: 0,
          command: 'test',
          durationMs: 5,
          code: 1,
          reason: 'exit',
          slow,
        },
      ],
    });
    const done = await primary.services.jobs.get(job.id);
    assert.equal(done.state, 'failed');
    const [run] = done.metadata.checkRuns;
    assert.equal(run.code, 1);
    assert.deepEqual(
      run.slow,
      slow[0] === test && slow.length === 1 ? slow : undefined
    );
  }
});
