import assert from 'node:assert/strict';
import { it } from 'node:test';

import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

import { issueKey, pageIssues } from '../auth/page-issues.mjs';

it('isolates current and stale issue endpoints in either page order', async () => {
  await using fixture = await createTestServices({
    issueProvider: async project => issueProvider(project),
  });
  const { services } = fixture;
  const project = await services.projects.create({
    name: 'page',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const job = await services.queue.enqueue(
    {
      project: project.id,
      title: 'page',
      prompt: 'test',
      links: { issues: ['#12'] },
    },
    { by: 'test' }
  );
  const current = job.links?.issues[0];
  assert.ok(current);
  const stale = { ...current, endpoint: 'other' };
  for (const order of [
    [current, stale],
    [stale, current],
  ]) {
    const jobs = order.map(item => ({ ...job, links: { issues: [item] } }));
    const fresh = await pageIssues(services, jobs, null);
    assert.deepEqual([...fresh.keys()], [issueKey(current)]);
    assert.equal(fresh.has(issueKey(stale)), false);
  }
});
