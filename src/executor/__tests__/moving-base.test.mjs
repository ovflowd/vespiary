import assert from 'node:assert/strict';
import { rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/fs.mjs';
import {
  by,
  changes,
  head,
  finish,
} from '#services/__tests__/review-fixtures.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

for (const conflict of [false, true]) {
  it(`rechecks a one-attempt review fix after main moves (conflict ${conflict})`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const { queue, reviews, projects } = h.services;
    const checks = join(h.paths.home, 'checks');
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
      providerOverrides: {
        review: { convergence: 'strict' },
        mergeQueue: {
          checks: [
            [
              process.execPath,
              '-e',
              `const fs=require('node:fs'); fs.appendFileSync(process.argv[1],fs.readFileSync('README.md','utf8').trim()+'\\n')`,
              checks,
            ],
          ],
        },
      },
    });
    const baseCommit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['commit', '--allow-empty', '-m', 'work']);
    const commit = git(source, ['rev-parse', 'HEAD']);
    git(source, ['branch', 'topic']);
    await queue.enqueue(
      {
        project: project.id,
        maxAttempts: 1,
        title: 'work',
        provider: 'claude',
        prompt: 'edit',
        branch: 'topic',
      },
      by
    );
    await finish(h, 'done', { commit, baseCommit });
    await reviews.tick();
    await finish(h, changes.replace(head, commit), { baseCommit: commit });
    await reviews.tick();
    const [fix] = await queue.list();
    assert.equal(fix.metadata.fixCommit, commit);
    // Give this strict review fixture the single attempt used by convergence
    // fixes and route it to the harness's local fake provider.
    await h.store.run(
      "UPDATE jobs SET max_attempts = 1, node_affinity = NULL, provider = 'claude' WHERE id = ?",
      [fix.id]
    );
    const pause = join(h.paths.home, 'pause');
    const pid = join(h.paths.home, 'pid');
    await writeFile(pause, '');
    await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause, FAKE_AGENT_PIDFILE: pid });
    await executor.start();
    await waitForState(h.services, fix.id, [
      'running',
      'failed',
      'parked',
    ]).then(job => assert.equal(job.state, 'running', job.error ?? ''));
    await waitUntil(() => pathExists(pid));
    const root = h.paths.worktree('demo', fix.id);
    await writeFile(join(root, 'README.md'), 'job\n');
    await writeFile(join(root, 'new'), 'draft');
    await writeFile(
      join(source, conflict ? 'README.md' : 'upstream'),
      'main\n'
    );
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'move']);
    const tip = git(source, ['rev-parse', 'HEAD']);
    const second = join(h.paths.home, 'second');
    await writeFile(second, '');
    await rm(pid);
    await h.agentEnv({
      FAKE_AGENT_PAUSE_FILE: second,
      FAKE_AGENT_PIDFILE: pid,
    });
    await rm(pause);
    await waitUntil(async () => {
      const job = await h.services.jobs.get(fix.id);
      assert.ok(
        !['parked', 'failed', 'succeeded'].includes(job.state),
        job.error ?? job.state
      );
      return pathExists(pid);
    });
    assert.equal(git(root, ['rev-parse', 'MERGE_HEAD']), tip);
    if (conflict) {
      const text = await readFile(join(root, 'README.md'), 'utf8');
      assert.match(text, /<<<<<<<[\s\S]*job[\s\S]*main/);
      await writeFile(join(root, 'README.md'), 'resolved');
      assert.ok(git(root, ['ls-files', '-u']));
    }
    await rm(second);
    const done = await waitForState(h.services, fix.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 0);
    const runs = await readFile(checks, 'utf8');
    assert.equal(runs, conflict ? 'job\nresolved\n' : 'job\njob\n');
    assert.equal(done.metadata.gatePassed, true);
    assert.equal(done.metadata.baseRequeues, 1);
    git(root, ['merge-base', '--is-ancestor', tip, 'HEAD']);
    assert.equal(git(root, ['show', 'HEAD:new']), 'draft');
    assert.equal(
      git(root, ['show', 'HEAD:README.md']),
      conflict ? 'resolved' : 'job'
    );
  });
}

it('bounds base rechecks on the node holding the worktree without spending attempts', async () => {
  await using h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const { projects, queue } = h.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const { id } = await queue.enqueue(
    { project: project.id, title: 'edit', prompt: 'edit', maxAttempts: 1 },
    by
  );
  for (let move = 1; move <= 4; move++) {
    const job = await queue.lease({ nodeId: 'worker' });
    assert.ok(job);
    const result = await queue.fail(job.id, job.leaseToken, {
      baseMoved: true,
      error: 'base moved',
    });
    assert.equal(result.attempts, 0);
    assert.equal(result.state, move === 4 ? 'failed' : 'queued');
    const other = await queue.lease({ nodeId: 'other' });
    assert.equal(other, null);
  }

  await queue.retry(id, by);
  const again = await queue.lease({ nodeId: 'worker' });
  assert.ok(again);
  const moved = await queue.fail(again.id, again.leaseToken, {
    baseMoved: true,
    error: 'base moved',
  });
  assert.equal(moved.state, 'queued');
  assert.equal(moved.metadata.baseRequeues, 1);
});
