import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { apiIdentity } from '#git/hosts.mjs';
import { backfill } from '#store/migrations/071_issue_endpoints.mjs';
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

/** @param {'lost'|'comment'|'update'} failure - First attempt failure
 * @returns {Promise<{ writes: string[], recover: () => void,
 * [Symbol.asyncDispose]: () => PromiseLike<void> } & Record<string, any>>} */
async function outcomeFixture(failure) {
  /** @type {string[]} */
  const writes = [];
  let first = true;
  const connection = { connectionId: 'connection-test', endpoint: 'fixture' };
  const fixture = await createTestServices({
    issueProvider: async project => {
      const adapter = issueProvider(project, writes);
      return {
        ...adapter,
        repo: { ...adapter.repo, ...connection },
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
    connection,
    store: fixture.store,
    clock: fixture.clock,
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
    fixture.clock.advance(10 * MINUTE_MS);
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
    assert.equal(writes.length, 1, 'a refused delivery waits ten minutes');
    fixture.clock.advance(10 * MINUTE_MS);
    await services.issues.drain();
    assert.equal(writes.length, 2);
    assert.ok(writes[1].startsWith(failure));
    const pending = await services.kv.keys('issue.outcomes');
    assert.deepEqual(pending, []);
    const leases = await services.leases.list('issue.outcomes');
    assert.deepEqual(leases, []);
  }
});

it('drops the outcomes of a removed project', async () => {
  await using fixture = await outcomeFixture('comment');
  const { services, job, writes } = fixture;
  for (const when of /** @type {const} */ (['finish', 'landing'])) {
    await services.issues.stageOutcome(job, when, { commit: 'deadbeef' });
  }
  await services.queue.cancel(job.id, { by: 'test' });
  await services.projects.remove(job.projectId);
  await services.issues.drain();
  const pending = await services.kv.keys('issue.outcomes');
  assert.deepEqual(pending, []);
  assert.deepEqual(writes, []);
});

it('migrates verified pending finish and landing deliveries and retains unresolved ones', async () => {
  for (const verified of [true, false]) {
    await using fixture = await outcomeFixture('comment');
    fixture.recover();
    const { services, store, clock, job, writes, connection } = fixture;
    const account = await services.git.createAccount({
      label: 'legacy',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'token',
      isDefault: true,
    });
    connection.connectionId = account.id;
    connection.endpoint = apiIdentity('https://api.github.com');
    const item = job.links?.issues[0];
    assert.ok(item?.authorized);
    const links = {
      issues: [
        {
          ...item,
          connectionId: account.id,
          endpoint: undefined,
          refreshedAt: clock.now() + 1,
        },
      ],
    };
    await store.run('UPDATE jobs SET issue_links = ? WHERE id = ?', [
      JSON.stringify(links),
      job.id,
    ]);
    for (const when of /** @type {const} */ (['finish', 'landing'])) {
      await services.issues.stageOutcome({ ...job, links }, when, {
        commit: 'deadbeef',
      });
    }
    clock.advance(10);
    if (!verified) {
      await services.git.updateAccount(account.id, { secret: 'replacement' });
    }
    await backfill(store);
    await services.issues.drain();
    await services.issues.drain();
    assert.equal(
      writes.filter(row => row.startsWith('comment:')).length,
      verified ? 2 : 0
    );
    assert.equal(
      writes.filter(row => row === 'update:12:closed').length,
      verified ? 1 : 0
    );
    const pending = await services.kv.keys('issue.outcomes');
    assert.equal(pending.length, verified ? 0 : 2);
    for (const key of pending) {
      const held = await services.kv.get('issue.outcomes', key);
      assert.equal(held.needsVerification, true);
      assert.equal(held.job.links.issues[0].endpoint, undefined);
    }
  }
});

it('parks an unverified outcome once and only when a delivery was enabled', async () => {
  const enabled = {
    writes: true,
    comments: 'send',
    commentOnFinish: true,
    commentOnLanding: true,
    closeOnLanding: true,
  };
  for (const { when, issues, connectionId, held } of /** @type {const} */ ([
    { when: 'finish', issues: {}, held: 1 },
    { when: 'landing', issues: { comments: 'draft' }, held: 1 },
    { when: 'landing', issues: { writes: false }, held: 0 },
    { when: 'finish', issues: { commentOnFinish: false }, held: 0 },
    { when: 'finish', issues: { comments: 'draft' }, held: 0 },
    { when: 'finish', issues: {}, connectionId: 'replaced', held: 0 },
  ])) {
    await using fixture = await outcomeFixture('comment');
    fixture.recover();
    const { services, store, job, writes } = fixture;
    await services.projects.update(job.projectId, {
      providerOverrides: { issues: { ...enabled, ...issues } },
    });
    const item = job.links?.issues[0];
    assert.ok(item);
    const links = {
      issues: [
        {
          ...item,
          endpoint: undefined,
          connectionId: connectionId ?? item.connectionId,
        },
      ],
    };
    await services.issues.stageOutcome({ ...job, links }, when, {
      commit: 'deadbeef',
    });
    await services.issues.drain();
    const pending = await services.kv.keys('issue.outcomes');
    assert.equal(pending.length, held);
    assert.deepEqual(writes, []);
    const leases = await store.all('SELECT * FROM leases');
    await services.issues.drain();
    const later = await store.all('SELECT * FROM leases');
    assert.deepEqual(later, leases);
  }
});
