import assert from 'node:assert/strict';
import { join } from 'node:path';
import { it, mock } from 'node:test';

import { checkTransportExpiry } from '#git/transport.mjs';

const dispose = mock.fn(async () => {});
mock.module('#git/transport.mjs', {
  namedExports: {
    checkTransportExpiry,
    prepareTransport: async () => ({ env: {}, dispose }),
  },
});

const { createExecutorHarness, createSourceRepo, git, waitForState } =
  await import('#test/executor.mjs');

for (const rejectCleanup of [false, true]) {
  it(`fails and alerts the owner when receive-pack follows a dangling alias to a configured base (cleanup fails: ${rejectCleanup})`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const bare = join(source, 'origin.git');
    git(source, ['clone', '--bare', '--quiet', source, bare]);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${bare}`,
      pushBranches: true,
      providerOverrides: { protectedBranches: ['Stable'] },
      setupCommand: 'echo generated > setup-output.txt',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Add a file',
        prompt: 'Go.',
        provider: 'claude',
      },
      { by: 'test' }
    );
    const topic = `refs/heads/vespiary/${job.id}`;
    const stable = 'refs/heads/stable';
    git(bare, ['symbolic-ref', topic, stable]);
    assert.equal(git(bare, ['branch', '--list', 'stable']), '');
    let cleanupFailed = false;
    dispose.mock.mockImplementation(async () => {
      if (rejectCleanup && git(bare, ['branch', '--list', 'stable'])) {
        cleanupFailed = true;
        throw new Error('EIO removing SSH key');
      }
    });
    t.after(() => dispose.mock.restore());
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(cleanupFailed, rejectCleanup);
    assert.equal(done.state, 'failed', done.error ?? '');
    assert.match(
      done.error ?? '',
      /SECURITY ALERT: protected refs changed: refs\/heads\/stable/
    );
    const alert = h
      .eventsOf('alert')
      .find(
        event => event.subjectId === job.id && event.data.kind === 'security'
      );
    assert.equal(alert?.data.level, 'error');
    assert.equal(git(bare, ['symbolic-ref', topic]), stable);
    const sha = git(bare, ['rev-parse', stable]);
    assert.ok(String(alert?.data.text).includes(sha));
    assert.match(
      git(bare, ['log', '-1', '--format=%B', stable]),
      new RegExp(`Vespiary-Job: ${job.id}`)
    );
  });
}
