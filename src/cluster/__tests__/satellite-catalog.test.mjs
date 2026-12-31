import assert from 'node:assert/strict';
import { it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { createClusterModule } from '../index.mjs';
import { createNodeToken } from './node-token.mjs';

it("says on a job's page which tools and skills a satellite did not get", async () => {
  await using primary = await startTestDaemon({
    modules: [createClusterModule()],
  });
  const { queue, kv } = primary.services;
  const { id: project } = await createProject(primary.services);
  const skill = { name: 'notes', version: '1', status: 'verified', files: {} };
  await kv.set('agent-catalog', 'catalog', {
    servers: {},
    hubs: {},
    skills: {
      notes: { skill, hub: 'x', global: false, projects: { [project]: true } },
    },
  });
  const job = await queue.enqueue(
    { project, title: 'work', prompt: 'x' },
    { by: 'test' }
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
    nodeId: 'n_catalog',
    name: 'build-1',
    labels: [],
    capacity: 1,
    version: VERSION,
  });
  const leased = await call('/cluster/lease', { requestId: 'request-1' });
  assert.equal(leased.job.id, job.id);
  const page = await primary.adminFetch(`/api/v1/jobs/${job.id}`);
  const { catalog } = /** @type {any} */ (await page.json());
  assert.deepEqual(catalog, {
    warnings: [
      'Node build-1 gets no tools or skills, so the job runs there without: notes.',
    ],
    servers: [],
    skills: [],
  });
});
