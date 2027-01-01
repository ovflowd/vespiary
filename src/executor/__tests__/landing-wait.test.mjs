import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

const by = { by: 'owner' };

it('starts a job that waited from the state with the landed change', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const { queue, projects, audit } = h.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    defaultBranch: 'main',
  });
  const input = { project: project.id, title: 'Add', prompt: 'Go.' };
  const first = await queue.enqueue(input, by);
  const next = await queue.enqueue(
    {
      ...input,
      provider: 'claude',
      dependsOn: [first.id],
      startAfter: 'landed',
    },
    by
  );
  const held = await queue.lease({ nodeId: 'other' });
  assert.equal(held?.id, first.id);
  git(source, ['checkout', '--quiet', '-b', 'work']);
  await writeFile(join(source, 'added.js'), 'work\n');
  git(source, ['add', 'added.js']);
  git(source, ['commit', '--quiet', '-m', 'add']);
  const commit = git(source, ['rev-parse', 'HEAD']);
  await queue.complete(first.id, held.leaseToken, { resultSummary: 'done' });
  await h.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    JSON.stringify({ commit }),
    first.id,
  ]);
  git(source, ['checkout', '--quiet', 'main']);
  git(source, ['merge', '--quiet', '--no-ff', '-m', 'land', 'work']);
  const landed = git(source, ['rev-parse', 'HEAD']);
  await audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: 'merge.landed',
    target: first.id,
  });
  await queue.releaseLanded();

  await executor.start();
  const done = await waitForState(h.services, next.id, ['succeeded']);

  assert.equal(done.metadata.baseCommit, landed);
});

it('starts a job that waited for work which changed nothing', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const { queue, projects } = h.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    defaultBranch: 'main',
  });
  const input = { project: project.id, title: 'Look', prompt: 'Go.' };
  const first = await queue.enqueue({ ...input, provider: 'claude' }, by);
  const next = await queue.enqueue(
    {
      ...input,
      provider: 'claude',
      dependsOn: [first.id],
      startAfter: 'landed',
    },
    by
  );

  await executor.start();
  await waitForState(h.services, first.id, ['succeeded']);
  await queue.releaseLanded();
  const done = await waitForState(h.services, next.id, ['succeeded']);

  assert.equal(done.state, 'succeeded');
});
