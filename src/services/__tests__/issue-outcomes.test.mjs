import assert from 'node:assert/strict';
import { it } from 'node:test';

import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';

it('sends draft searches only to a uniquely selected repository', async () => {
  /** @type {string[]} */
  const calls = [];
  await using fixture = await createTestServices({
    issueProvider: async project => ({
      ...issueProvider(project),
      search: async q => {
        calls.push(`${project.name}:${q}`);
        return [];
      },
    }),
  });
  const { services } = fixture;
  for (const name of ['github', 'gitlab']) {
    await services.projects.create({
      name,
      sourceKind: 'git',
      source: `https://${name}.com/acme/test.git`,
    });
  }
  for (const [query, expected] of /** @type {const} */ ([
    [{}, []],
    [{ repo: 'acme/test' }, []],
    [{ project: 'github' }, ['github:private-draft']],
    [{ repo: 'acme/test', host: 'gitlab' }, ['gitlab:private-draft']],
    [{ project: 'github', repo: 'other/test' }, []],
  ])) {
    calls.length = 0;
    await services.issues.search(null, { q: 'private-draft', ...query });
    assert.deepEqual(calls, expected);
  }
});

/** @param {'lost'|'comment'|'update'} failure - First attempt failure */
async function outcomeFixture(failure) {
  /** @type {string[]} */
  const writes = [];
  let first = true;
  const fixture = await createTestServices({
    issueProvider: async project => {
      const adapter = issueProvider(project, writes);
      return {
        ...adapter,
        comment: async (key, body) => {
          if (first && failure === 'comment') {
            throw new Error('Comment rejected');
          }
          await adapter.comment(key, body);
          if (first && failure === 'lost') {
            throw new Error('Response lost');
          }
        },
        update: async (key, patch) => {
          if (first && failure === 'update') {
            throw new Error('Update rejected');
          }
          await adapter.update(key, patch);
        },
      };
    },
  });
  const { services } = fixture;
  const project = await services.projects.create({
    name: 'test',
    sourceKind: 'git',
    source: 'https://github.com/acme/test.git',
    providerOverrides: {
      issues: {
        writes: true,
        comments: 'send',
        commentOnFinish: true,
        commentOnLanding: true,
        closeOnLanding: true,
      },
    },
  });
  const job = await services.queue.enqueue(
    {
      project: project.id,
      title: 'Test',
      prompt: 'Test',
      links: { issues: ['#12'] },
    },
    { by: 'test' }
  );
  return {
    writes,
    services,
    job,
    recover: () => {
      first = false;
    },
    [Symbol.asyncDispose]: () => fixture[Symbol.asyncDispose](),
  };
}

it('reconciles lost finish and landing comment responses', async () => {
  for (const when of /** @type {const} */ (['finish', 'landing'])) {
    await using fixture = await outcomeFixture('lost');
    const { services, job, writes } = fixture;
    await services.issues.stageOutcome(job, when, { commit: 'deadbeef' });
    await services.issues.drain();
    fixture.recover();
    await services.issues.drain();
    assert.equal(writes.filter(row => row.startsWith('comment:')).length, 1);
    const pending = await services.kv.keys('issue.outcomes');
    assert.deepEqual(pending, []);
  }
});

it('retries only the failed landing operation', async () => {
  for (const failure of /** @type {const} */ (['comment', 'update'])) {
    await using fixture = await outcomeFixture(failure);
    const { services, job, writes } = fixture;
    await services.issues.stageOutcome(job, 'landing', { commit: 'deadbeef' });
    await services.issues.drain();
    assert.equal(writes.length, 1);
    assert.ok(!writes[0].startsWith(failure));
    fixture.recover();
    await services.issues.drain();
    assert.equal(writes.length, 2);
    assert.ok(writes[1].startsWith(failure));
    const pending = await services.kv.keys('issue.outcomes');
    assert.deepEqual(pending, []);
  }
});
