import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

it('moves a job through the accounts of its provider, then waits, without using its only attempt', async t => {
  const h = await createExecutorHarness({
    agentEnv: {
      FAKE_AGENT_EXIT: '1',
      FAKE_AGENT_STDERR:
        "You've hit your weekly limit · resets Jan 3, 12am (UTC)",
    },
  });
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  /** @type {string[]} */
  const ids = [];
  for (const label of ['first', 'second']) {
    const { id } = await reviewedAccount(h.services, {
      provider: 'claude',
      label,
      authKind: 'api_key',
      secret: `sk-test-${label}`,
    });
    ids.push(id);
  }
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const job = await h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Limited',
      prompt: 'x',
      provider: 'claude',
      maxAttempts: 1,
    },
    { by: 'test' }
  );
  await executor.start();
  await waitUntil(
    async () => {
      const exhausted = await h.services.accounts.exhausted();
      const current = await h.services.jobs.get(job.id);
      return exhausted.length > 0 && current.state === 'queued';
    },
    { what: 'both accounts to reach their limit' }
  );
  const waiting = await h.services.jobs.get(job.id);
  assert.equal(waiting.attempts, 0);
  assert.equal(h.eventsOf('job.requeued').length, 2);
  for (const id of ids) {
    const account = await h.services.accounts.get(id);
    assert.equal(account.cooldownUntil, Date.UTC(2026, 0, 3));
  }

  await h.agentEnv({ FAKE_AGENT_EXIT: '0', FAKE_AGENT_STDERR: '' });
  await h.services.accounts.update(ids[1], { secret: 'sk-test-new' });
  const done = await waitForState(h.services, job.id, ['succeeded', 'failed']);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.metadata.usedAccountId, ids[1]);
});

it('keeps the attempt of a job whose account runs out before it starts', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  const { accounts, queue, projects, jobs } = h.services;
  const only = await reviewedAccount(h.services, {
    provider: 'claude',
    label: 'only',
    authKind: 'api_key',
    secret: 'sk-test',
  });
  const { pick } = accounts;
  t.mock.method(
    accounts,
    'pick',
    async (/** @type {Parameters<typeof pick>} */ ...args) => {
      await accounts.setCooldown(only.id, {
        until: Date.UTC(2099, 0, 1),
        error: 'usage limit',
      });
      return pick(...args);
    }
  );
  await projects.create({ name: 'demo', sourceKind: 'path', source });
  const job = await queue.enqueue(
    {
      project: 'demo',
      title: 'Raced',
      prompt: 'x',
      provider: 'claude',
      maxAttempts: 1,
    },
    { by: 'test' }
  );
  await executor.start();
  await waitUntil(() => h.eventsOf('job.requeued').length > 0, {
    what: 'the job to go back to the queue',
  });
  const waiting = await jobs.get(job.id);
  assert.equal(waiting.state, 'queued');
  assert.equal(waiting.attempts, 0);
  assert.equal(waiting.error, 'account only is usage limited');
});
