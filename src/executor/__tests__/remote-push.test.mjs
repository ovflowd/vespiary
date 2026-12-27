import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  createExecutorHarness,
  git,
  cleanupExecutors,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { recoveryRef } from '../git.mjs';
import { pushJob, servePushes } from '../push-job.mjs';
import { satellite } from './fixtures/satellite.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */

/** @param {ModuleContext} ctx - Original node
 * @returns {ModuleContext} Member without the tunnel
 */
const otherMember = ctx => ({
  ...ctx,
  nodeId: 'other',
  config: {
    ...ctx.config,
    cluster: {
      ...ctx.config.cluster,
      mode: /** @type {const} */ ('member'),
    },
  },
});

/** @param {string} cwd - Repository
 * @returns {string[]} Objects a partial clone has not downloaded */
const missing = cwd =>
  git(cwd, ['rev-list', '--objects', '--all', '--quiet', '--missing=print'])
    .split('\n')
    .filter(line => line.startsWith('?'));

for (const dropped of [false, true]) {
  it(`recovers from a blobless clone without the Git host (history dropped by the host: ${dropped})`, async t => {
    const { h, source, cwd, primary, start, finish } = await satellite(t, [
      '--filter=blob:none',
    ]);
    // Two versions of a file on another branch: a checkout of its tip
    // downloads only the newer one.
    git(source, ['switch', '-qc', 'other']);
    for (const text of ['first', 'second']) {
      await writeFile(join(source, 'other'), text);
      git(source, ['add', 'other']);
      git(source, ['commit', '-qm', text]);
    }
    git(source, ['switch', '-q', 'main']);
    git(cwd, ['fetch', '-q', 'origin']);
    const job = await start('');
    await writeFile(join(cwd, 'new'), 'saved only here');
    git(cwd, ['add', 'new']);
    git(cwd, ['commit', '-qm', 'saved only here']);
    git(cwd, ['merge', '-q', '--no-edit', 'origin/other']);
    const { commit, options } = await finish(job);
    await recoveryRef(options, job.id, commit);
    const absent = missing(cwd);
    assert.notEqual(absent.length, 0);
    const branch = `vespiary/${job.id}`;

    if (dropped) {
      git(source, ['branch', '-qD', 'other']);
      await assert.rejects(
        pushJob(primary, job.id),
        /history that the Git host no longer has/
      );
      assert.equal(git(source, ['branch', '--list', branch]), '');
      const left = await h.services.jobs.get(job.id);
      assert.equal(left.metadata.pushed, false);
    } else {
      const pushed = await pushJob(primary, job.id);
      assert.equal(pushed.metadata.pushed, true);
      assert.equal(git(source, ['rev-parse', branch]), commit);
      git(source, ['rev-list', '--objects', '--quiet', branch]);
    }
    assert.deepEqual(missing(cwd), absent);
  });
}

for (const legacy of [false, true]) {
  it(`publishes the satellite recovery ref without a primary checkout (custom branch: ${legacy})`, async t => {
    const { h, source, cwd, primary, tunnel, start, finish } =
      await satellite(t);
    const job = await start(legacy ? 'custom' : '');
    await writeFile(join(cwd, 'new'), randomBytes(1100000));
    git(cwd, ['add', 'new']);
    git(cwd, ['commit', '-qm', 'saved only here']);
    const { commit, options } = await finish(job);
    await assert.rejects(pushJob(primary, job.id), /saved job ref/);
    await recoveryRef(options, job.id, commit);
    git(cwd, ['commit', '--allow-empty', '-qm', 'newer']);

    if (!legacy) {
      tunnel.corrupt = true;
      await assert.rejects(pushJob(primary, job.id), /damaged/);
      assert.equal(git(source, ['branch', '--list', `vespiary/${job.id}`]), '');
      tunnel.corrupt = false;
    }
    if (legacy) {
      const branch = `vespiary/${job.id}`;
      const original = git(source, ['rev-parse', 'HEAD']);
      git(source, ['branch', branch]);
      git(source, ['commit', '--allow-empty', '-qm', 'advance main']);
      await assert.rejects(
        pushJob(primary, job.id),
        /recovery branch already exists/
      );
      assert.equal(git(source, ['rev-parse', branch]), original);
      git(source, ['branch', '-d', branch]);
    }
    const request = pushJob(legacy ? otherMember(primary) : primary, job.id);
    if (legacy) {
      await waitUntil(async () => {
        const keys = await h.services.kv.keys('git.saved-push');
        return keys.length === 1;
      });
      await servePushes(primary);
    }
    const pushed = await request;
    assert.equal(pushed.metadata.pushed, true);
    assert.equal(pushed.branch, `vespiary/${job.id}`);
    assert.equal(git(source, ['branch', '--list', 'custom']), '');
    assert.equal(git(source, ['rev-parse', `vespiary/${job.id}`]), commit);
    // The node's recovery ref has served its purpose.
    assert.equal(git(cwd, ['for-each-ref', 'refs/vespiary/unpushed']), '');
  });
}

it('accepts a request on another member only for the same finished attempt', async t => {
  const h = await createExecutorHarness();
  cleanupExecutors(t, h, h.executor());
  const { services } = h;
  const { queue, kv } = services;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/repo.git',
    defaultBranch: 'main',
  });
  const job = await queue.enqueue(
    { project: project.id, title: 'Edit', prompt: 'Go' },
    { by: 'test' }
  );
  const lease = await queue.lease({ nodeId: h.ctx.nodeId });
  assert.ok(lease);
  await queue.markRunning(job.id, lease.leaseToken, {
    branch: `vespiary/${job.id}`,
  });
  await queue.complete(job.id, lease.leaseToken, {
    resultText: 'done',
    metadata: {
      commit: 'a'.repeat(40),
      commits: 1,
      pushed: false,
      repositoryIdentity: 'b'.repeat(64),
    },
  });
  const request = pushJob(otherMember(h.ctx), job.id);
  const refused = assert.rejects(request, /job changed before pushing/);

  await waitUntil(async () => {
    const keys = await kv.keys('git.saved-push');
    return keys.length === 1;
  });
  await h.store.run('UPDATE jobs SET attempts=attempts+1 WHERE id=?', [job.id]);
  await servePushes(h.ctx);
  await refused;
});
