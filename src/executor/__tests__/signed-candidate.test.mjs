import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

it('builds a merge queue candidate that only it may sign on a node whose job limit is 0', async t => {
  const h = await createExecutorHarness({ maxConcurrentJobs: 0 });
  const executor = h.executor();
  const source = await createSourceRepo();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
    await rm(source, { recursive: true, force: true });
  });
  const base = git(source, ['rev-parse', 'main']);
  git(source, ['switch', '--quiet', '-c', 'work']);
  await writeFile(join(source, 'work.txt'), 'work\n');
  git(source, ['add', 'work.txt']);
  git(source, ['commit', '--quiet', '-m', 'work']);
  const head = git(source, ['rev-parse', 'HEAD']);
  git(source, ['switch', '--quiet', 'main']);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    setupCommand: 'echo setup ran >&2; exit 1',
  });
  const ordinary = await h.services.queue.enqueue(
    { project: 'demo', title: 'Work', prompt: 'Do it', provider: 'claude' },
    { by: 'test' }
  );
  const candidate = await h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Integrate j_x',
      prompt: 'Apply the reviewed range',
      mode: 'rw',
      baseRef: base,
      maxAttempts: 1,
      nodeAffinity: h.ctx.nodeId,
      metadata: {
        deterministic: true,
        requireSignature: true,
        replayChange: false,
        mergeMethod: 'squash',
        mergeHead: head,
        reviewedBase: base,
        mergeMessage: 'work',
      },
    },
    { by: 'merge-queue' }
  );
  const status = await executor.status();
  assert.equal(status.capacity, 0);
  await executor.start();
  const done = await waitForState(h.services, candidate.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.match(String(done.resultSummary), /^INTEGRATED/);
  assert.equal(done.metadata.committed, true);
  assert.equal(
    git(source, ['log', '-1', '--format=%an <%ae>', done.metadata.commit]),
    'Test <test@example.com>'
  );
  const waiting = await h.services.jobs.get(ordinary.id);
  assert.equal(waiting.state, 'queued', 'no other job starts');
});
