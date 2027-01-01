import assert from 'node:assert/strict';
import { it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';

import { createClusterModule } from '../index.mjs';
import { createNodeToken } from './node-token.mjs';

it('ends a job without a project and leases the one behind it', async () => {
  const primary = await startTestDaemon({ modules: [createClusterModule()] });
  try {
    const { queue, jobs } = primary.services;
    const gone = await createProject(primary.services, 'gone');
    await createProject(primary.services);
    const work = { title: 'work', prompt: 'x' };
    const orphan = await queue.enqueue(
      { ...work, project: 'gone', priority: 1 },
      { by: 'test' }
    );
    const next = await queue.enqueue(
      { ...work, project: 'demo' },
      { by: 'test' }
    );
    // Left by an older release, which could remove a project beside this.
    await withStore(primary, store =>
      store.run('DELETE FROM projects WHERE id = ?', [gone.id])
    );
    const { token } = await createNodeToken(primary, 'sat');
    /**
     * @param {string} path - Cluster route
     * @param {unknown} body - What the node sends
     * @returns {Promise<any>} The answer
     */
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
      nodeId: 'n_orphan',
      name: 'sat-orphan',
      labels: [],
      capacity: 1,
      version: VERSION,
    });

    const first = await call('/cluster/lease', { requestId: 'request-1' });
    const second = await call('/cluster/lease', { requestId: 'request-1' });

    assert.equal(first.job, null);
    assert.equal(second.job.id, next.id);
    const ended = await jobs.get(orphan.id);
    assert.equal(ended.state, 'cancelled');
    assert.equal(ended.error, 'its project was removed');
  } finally {
    await primary.stop();
  }
});
