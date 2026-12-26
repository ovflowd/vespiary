import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

import { issueKey, pageIssues } from '../page-issues.mjs';

/** @import { IssueSummary } from '../../../services/issues/types.d.ts' */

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

it('tells a host that could not be asked from one that refused', async () => {
  /** @type {Partial<ReturnType<typeof issueProvider>> | null} */
  let host = {};
  await using fixture = await createTestServices({
    issueProvider: async project =>
      host && { ...issueProvider(project), ...host },
  });
  const { services } = fixture;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const job = await services.queue.enqueue(
    { project: project.id, title: 'x', prompt: 'x', links: { issues: ['#1'] } },
    { by: 'test' }
  );
  /**
   * The answers for the job's issue.
   *
   * @returns {Promise<(IssueSummary | null)[]>} The issue of each job.
   */
  const read = async () => {
    const fresh = await pageIssues(services, [job], null);
    return [...fresh.values()];
  };
  host = { read: () => Promise.reject(new Error('connect ECONNREFUSED')) };
  const offline = await read();
  assert.deepEqual(offline, [null]);
  host = { read: () => Promise.resolve(null) };
  const refused = await read();
  assert.deepEqual(refused, []);
  host = null;
  const withoutAccount = await read();
  assert.deepEqual(withoutAccount, [null]);
});

it('waits two seconds for the host and tells no answer from a refusal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = Promise.withResolvers();
  const services = /** @type {any} */ ({
    issues: {
      visibleLinks: async (/** @type {any} */ { issues }) => {
        const [{ key }] = issues;
        if (key === 'silent') {
          await late.promise;
        }
        return { issues: key === 'refused' ? [] : issues };
      },
    },
  });
  const issues = ['known', 'refused', 'silent'].map(
    key => /** @type {any} */ ({ projectId: 'p', key, url: key })
  );
  let done = false;
  /**
   * Read the page and note when that ended.
   *
   * @returns {Promise<Map<string, IssueSummary | null>>} The issues of the page by key.
   */
  const read = async () => {
    const found = await pageIssues(services, [{ links: { issues } }], null);
    done = true;
    return found;
  };
  const reading = read();
  t.mock.timers.tick(1999);
  await setImmediate();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  const found = await reading;
  const expected = [
    [issueKey(issues[0]), issues[0]],
    [issueKey(issues[2]), null],
  ];
  assert.deepEqual([...found], expected);
  late.resolve(undefined);
  await setImmediate();
  assert.deepEqual([...found], expected, 'a late answer changes nothing');
});
