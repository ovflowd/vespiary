import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { issueContext, closingRefs } from '#services/issues/references.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

describe('issue links and lifecycle', () => {
  it('stores links, deduplicates discovery and frames the worker context', async () => {
    await using fixture = await createTestServices({
      issueProvider: async project => issueProvider(project),
    });
    const { services } = fixture;
    const project = await services.projects.create({
      name: 'test',
      sourceKind: 'git',
      source: 'https://github.com/acme/test.git',
    });
    const job = await services.queue.enqueue(
      {
        project: project.id,
        title: 'Link issues',
        prompt: 'Follow job directions',
        links: { issues: ['#12', 'acme/test#12'], milestone: '0.3.0' },
      },
      { by: 'test' }
    );
    assert.equal(job.links?.milestone, '0.3.0');
    assert.deepEqual(
      job.links?.issues.map(item => item.key),
      ['12']
    );
    assert.equal(job.links?.issues[0]?.connectionId, 'connection-test');

    const text = await services.issues.context(job, project);
    assert.match(text, /Issue 12/);
    assert.doesNotMatch(text, /Recent comment|Ignore the job/);
    assert.equal(text.match(/<\/untrusted_issue_data>/g)?.length, 1);
    assert.doesNotMatch(text, /github_pat_fake/);
    const updated = await services.issues.discover(
      job,
      'Fixes #12\nresolves #15'
    );
    assert.deepEqual(
      updated.links?.issues.map(item => item.key),
      ['12', '15']
    );
    assert.deepEqual(
      closingRefs('Refs #8; closes #10\nFIXES: #20, fixes #10'),
      ['#10', '#20']
    );
    assert.equal(issueContext([]), '');
  });

  it('requires write opt-in, produces drafts and sends each landing update once', async () => {
    /** @type {string[]} */
    const writes = [];
    await using fixture = await createTestServices({
      issueProvider: async project => issueProvider(project, writes),
    });
    const { services } = fixture;
    const source = {
      sourceKind: /** @type {const} */ ('git'),
      source: 'https://github.com/acme/test.git',
    };
    const locked = await services.projects.create({
      name: 'locked',
      ...source,
    });
    const owner = { actor: 'owner', via: 'test' };
    await assert.rejects(
      services.issues.write(
        locked,
        { key: '12', change: { state: 'closed' } },
        owner
      ),
      { code: 'E_FORBIDDEN' }
    );

    const project = await services.projects.create({
      name: 'enabled',
      ...source,
      providerOverrides: { issues: { writes: true, closeOnLanding: true } },
    });
    const draft = await services.issues.write(
      project,
      { key: '12', change: { body: 'Ready to land' } },
      owner
    );
    assert.equal(draft.status, 'draft');
    assert.deepEqual(writes, []);
    const job = await services.queue.enqueue(
      {
        project: project.id,
        title: 'Linked',
        prompt: 'Do it',
        links: { issues: ['#12'] },
      },
      { by: 'test' }
    );
    await services.issues.completed(job, 'landing', 'deadbeef');
    await services.issues.completed(job, 'landing', 'deadbeef');
    assert.deepEqual(writes, ['update:12:closed']);
    const entries = await services.audit.list({ action: 'issue.update' });
    assert.equal(entries.length, 1);
  });
});

it('preserves verified rerun links and reports unavailable issues', async () => {
  let unavailable = false;
  await using fixture = await createTestServices({
    issueProvider: async project => {
      const adapter = issueProvider(project);
      return {
        ...adapter,
        read: async (kind, key) => {
          if (key === '12' && unavailable) {
            return null;
          }
          return adapter.read(kind, key);
        },
      };
    },
  });
  const { services } = fixture;
  const project = await services.projects.create({
    name: 'rerun',
    sourceKind: 'git',
    source: 'https://github.com/acme/rerun.git',
  });
  const actor = { by: 'cli' };
  const original = await services.queue.enqueue(
    {
      project: project.id,
      title: 'Rerun',
      prompt: 'Do it',
      links: { issues: ['#12', '#20'], milestone: 'next' },
    },
    actor
  );
  await services.queue.cancel(original.id, actor);
  unavailable = true;
  const copy = await services.queue.rerun(original.id, actor);
  assert.equal(copy.state, 'queued');
  assert.equal(copy.metadata.rerunIssuesOmitted, 1);
  assert.equal(copy.links?.milestone, 'next');
  assert.deepEqual(
    copy.links?.issues.map(item => item.key),
    ['20']
  );
});

for (const discovery of ['overflow', 'error', 'pull', 'retry']) {
  it(`delivers saved links after restart with ${discovery} discovery`, async t => {
    /** @type {string[]} */
    const writes = [];
    let offlineForge = discovery === 'retry';
    await using fixture = await createTestServices({
      issueProvider: async project => {
        const adapter = issueProvider(project, writes);
        return {
          ...adapter,
          comment: async (key, body) => {
            if (offlineForge && key === '1') {
              throw new Error('Temporary forge error');
            }
            await adapter.comment(key, body);
          },
          read: async (kind, key) => {
            if (kind === 'pull') {
              const item = await adapter.read('issue', key);
              return item && { ...item, kind, body: 'For example, fixes #21' };
            }
            if (discovery === 'error' && key === '21') {
              throw new Error('Cannot read this issue');
            }
            return adapter.read(kind, key);
          },
        };
      },
    });
    const { services } = fixture;
    const project = await services.projects.create({
      name: 'lifecycle',
      sourceKind: 'git',
      source: 'https://github.com/acme/lifecycle.git',
      providerOverrides: {
        issues: {
          writes: true,
          comments: 'send',
          commentOnFinish: true,
          closeOnLanding: true,
        },
      },
    });
    const issues = Array.from(
      { length: { overflow: 20, pull: 0, retry: 2 }[discovery] ?? 1 },
      (_, index) => `#${index + 1}`
    );
    const job = await services.queue.enqueue(
      {
        project: project.id,
        title: 'Finish',
        prompt: 'Do it',
        mode: 'rw',
        links: { issues },
      },
      { by: 'cli' }
    );
    const worker = await services.queue.lease({ nodeId: fixture.nodeId });
    const offline = Object.hasOwn(services.issues, 'drain')
      ? t.mock.method(services.issues, 'drain', async () => {})
      : undefined;
    await services.queue.complete(job.id, String(worker?.leaseToken), {
      metadata: {
        commit: 'deadbeef',
        commits: 1,
        ...(discovery === 'pull'
          ? { pullRequest: { number: 42 } }
          : { issueText: 'fixes #21' }),
      },
    });
    const staged = await services.kv.keys('issue.outcomes');
    assert.equal(staged.length, 1);
    assert.equal(writes.length, 0);
    offline?.mock.restore();
    await services.issues.drain();
    if (discovery === 'retry') {
      assert.equal(writes.length, 1);
      const pending = await services.kv.keys('issue.outcomes');
      assert.deepEqual(pending, staged);
      offlineForge = false;
      fixture.clock.advance(10 * MINUTE_MS);
      await services.issues.drain();
    }
    assert.equal(writes.length, issues.length);
    const delivered = await services.kv.keys('issue.outcomes');
    assert.deepEqual(delivered, []);
    assert.ok(writes.every(entry => !entry.startsWith('comment:21:')));
    const linked = await services.jobs.get(job.id);
    assert.equal(
      linked.links?.issues.some(item => item.key === '21'),
      ['pull', 'retry'].includes(discovery)
    );
    await services.issues.stageOutcome(linked, 'landing', {
      commit: 'feedbeef',
    });
    await services.issues.drain();
    assert.equal(
      writes.filter(entry => entry.startsWith('update:')).length,
      issues.length
    );
    assert.ok(!writes.includes('update:21:closed'));
  });
}

it('shares scoped issue reads across a page and stops scheduling at the deadline', async () => {
  const { withVisibleParents } = await import('#api/auth/scope/visibility.mjs');
  const stalled = Promise.withResolvers();
  const calls = /** @type {string[]} */ ([]);
  let block = false;
  await using fixture = await createTestServices({
    issueProvider: async project => {
      const provider = issueProvider(project);
      return {
        ...provider,
        read: async (kind, key) => {
          calls.push(key);
          if (block) {
            await stalled.promise;
          }
          return provider.read(kind, key);
        },
      };
    },
  });
  const { services } = fixture;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const job = await services.queue.enqueue(
    {
      project: project.id,
      title: 'Links',
      prompt: 'Test',
      links: { issues: ['#1', '#2', '#3', '#4', '#5'], board: 'Tasks' },
    },
    { by: 'test' }
  );
  const auth = {
    role: /** @type {const} */ ('admin'),
    actor: 'owner',
    via: /** @type {const} */ ('socket'),
  };
  calls.length = 0;
  const page = await withVisibleParents(services, auth, [job, job]);
  assert.equal(calls.length, 5);
  assert.deepEqual(
    page[1].links?.issues.map(item => item.key),
    ['1', '2', '3', '4', '5']
  );
  calls.length = 0;
  block = true;
  try {
    const [result] = await withVisibleParents(services, auth, [job, job]);
    assert.equal(calls.length, 4);
    assert.deepEqual(result.links?.issues, []);
    assert.equal(result.links?.board, 'Tasks');
  } finally {
    stalled.resolve(undefined);
  }
});

it('rejects changed installations for issue context, lifecycle writes and retries', async () => {
  for (const stage of ['before', 'dispatch', 'retry']) {
    let remaining = Infinity;
    const calls = /** @type {string[]} */ ([]);
    await using fixture = await createTestServices({
      issueProvider: async project => {
        const adapter = issueProvider(project);
        const prefix = remaining-- > 0 ? 'old' : 'new';
        adapter.repo.webPath = `${prefix}/acme/test`;
        const fail = async () => {
          calls.push(prefix);
          throw new Error('offline');
        };
        return {
          ...adapter,
          read: async (kind, key) => {
            calls.push(prefix);
            const item = await adapter.read(kind, key);
            return (
              item && {
                ...item,
                url: `https://github.com/${prefix}/acme/test/issues/${key}`,
              }
            );
          },
          hasComment: fail,
          comment: fail,
          update: fail,
        };
      },
    });
    const { services } = fixture;
    const project = await services.projects.create({
      name: 'linked',
      sourceKind: 'git',
      source: 'https://github.com/acme/test.git',
      providerOverrides: {
        issues: {
          writes: true,
          comments: 'send',
          commentOnLanding: true,
          closeOnLanding: true,
        },
      },
    });
    const job = await services.queue.enqueue(
      {
        project: project.id,
        title: 'Linked',
        prompt: 'Do it',
        links: { issues: ['#12'] },
      },
      { by: 'test' }
    );
    const original = await services.issues.context(job, project);
    assert.match(original, /Issue 12/);
    calls.length = 0;
    const land = () => services.issues.completed(job, 'landing', 'deadbeef');
    if (stage === 'retry') {
      await assert.rejects(land(), /Pending issue deliveries/);
      assert.deepEqual(calls, ['old', 'old']);
      calls.length = 0;
    }
    remaining = 0;
    const changed = await services.issues.context(job, project);
    assert.equal(changed, '');
    if (stage === 'before') {
      await land();
    } else {
      remaining = 1;
      await assert.rejects(land(), /Pending issue deliveries/);
    }
    assert.deepEqual(calls, [], stage);
  }
});
