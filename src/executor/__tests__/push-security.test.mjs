import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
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

const { pushJob } = await import('../push-job.mjs');

/**
 * @param {import('node:test').TestContext} t - Cleanup scope
 * @param {boolean} pushBranches - Publish as the job finishes
 */
const setup = async (t, pushBranches = true) => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  git(source, ['commit', '--allow-empty', '-m', 'base']);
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
    pushBranches,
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
  return { h, bare, executor, job, topic };
};

for (const rejectCleanup of [false, true]) {
  it(`fails and alerts the owner when receive-pack follows a dangling alias to a configured base (cleanup fails: ${rejectCleanup})`, async t => {
    const { h, bare, executor, job, topic } = await setup(t);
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

for (const scenario of /** @type {const} */ ([
  'landing',
  'rewind',
  'rewrite',
  'delete main',
  'retarget HEAD',
  'detach HEAD',
  'delete HEAD',
  'job tip',
  'job ancestor',
  'also move stable',
])) {
  it(`verifies concurrent remote changes during creation: ${scenario}`, async t => {
    const { h, bare, executor, job, topic } = await setup(t);
    const from = git(bare, ['rev-parse', 'main']);
    const previous = git(bare, ['rev-parse', 'main^']);
    const tree = git(bare, ['rev-parse', 'main^{tree}']);
    const rewrite = git(bare, [
      'commit-tree',
      tree,
      '-p',
      previous,
      '-m',
      'rewrite',
    ]);
    const to = git(bare, ['commit-tree', tree, '-p', from, '-m', 'landing']);
    git(bare, ['branch', 'alternate', 'main']);
    const advance = `echo ${to} >refs/heads/main`;
    const changes = {
      landing: advance,
      rewind: `echo ${previous} >refs/heads/main`,
      rewrite: `echo ${rewrite} >refs/heads/main`,
      'delete main': 'git branch -D main',
      'retarget HEAD': 'git symbolic-ref HEAD refs/heads/alternate',
      'detach HEAD': `echo ${from} >HEAD`,
      'delete HEAD': 'rm HEAD',
      'job tip': `cp ${topic} refs/heads/main`,
      'job ancestor': `git -c user.name=test -c user.email=test@example.org commit-tree ${tree} -p ${topic} -m later >refs/heads/main`,
      'also move stable': `${advance}\necho ${to} >refs/heads/stable`,
    };
    const hook = changes[scenario];
    await writeFile(
      join(bare, 'hooks', 'post-receive'),
      `#!/bin/sh\n${hook}\n`,
      { mode: 0o700 }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    const notes = await h.services.audit.list({
      action: 'git.protected-fast-forward',
    });
    if (scenario === 'landing') {
      assert.equal(done.state, 'succeeded', done.error ?? '');
      assert.equal(done.metadata.pushed, true, done.pushError ?? '');
      assert.equal(git(bare, ['rev-parse', topic]), done.metadata.commit);
      assert.equal(
        h
          .eventsOf('alert')
          .some(
            event =>
              event.subjectId === job.id && event.data.kind === 'security'
          ),
        false
      );
      assert.equal(notes.length, 1);
      assert.equal(notes[0].target, job.id);
      assert.deepEqual(notes[0].data, { ref: 'refs/heads/main', from, to });
      return;
    }
    assert.equal(done.state, 'failed', done.error ?? done.pushError ?? '');
    assert.match(done.error ?? '', /SECURITY ALERT/);
    assert.equal(notes.length, 0);
    if (scenario === 'rewind') {
      await executor.stop();
      const retry = () => h.services.queue.retry(job.id, { by: 'test' });
      await assert.rejects(retry(), /could not re-verify/);
      const failed = await h.services.jobs.get(job.id);
      assert.equal(failed.state, 'failed');
      await writeFile(join(bare, 'refs/heads/main'), `${from}\n`);
      git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/alternate']);
      await assert.rejects(retry(), /could not re-verify/);
      git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      const queued = await retry();
      assert.equal(queued.state, 'queued');
      assert.equal(queued.metadata.pushCheckpoint, undefined);
    }
  });
}

it('rechecks the original protected refs before accepting an already-pushed deferred branch', async t => {
  const { h, bare, executor, job } = await setup(t, false);
  const from = git(bare, ['rev-parse', 'main']);
  const previous = git(bare, ['rev-parse', 'main^']);
  await writeFile(
    join(bare, 'hooks', 'post-receive'),
    `#!/bin/sh\necho ${previous} >refs/heads/main\n`,
    { mode: 0o700 }
  );
  await executor.start();
  await waitForState(h.services, job.id, ['succeeded']);
  const push = () => pushJob(h.ctx, job.id);
  await assert.rejects(push(), /SECURITY ALERT/);
  await assert.rejects(push(), /remote still differs/);
  await assert.rejects(push(), /remote still differs/);
  await writeFile(join(bare, 'refs/heads/main'), `${from}\n`);
  const pushed = await push();
  assert.equal(pushed.metadata.pushed, true);
  assert.equal(pushed.metadata.pushCheckpoint, undefined);
});
