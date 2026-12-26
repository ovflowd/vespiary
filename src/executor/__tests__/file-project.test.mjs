import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createSourceGit } from '#sources/git.mjs';
import { settleWrites } from '#sources/write-back.mjs';
import {
  createExecutorHarness,
  fakeReviewPath,
  git,
  waitForState,
} from '#test/executor.mjs';
import {
  createFakeRemote,
  FAKE_HOST_KEY,
  FAKE_PRIVATE_KEY,
} from '#test/remote.mjs';

import { LAUNCH_FILE } from '../constants.mjs';

/** @import {ExecutorHarness} from '#test/types.d.ts' */
/** @import {TestContext} from 'node:test' */
/** Release the launcher resources in the order this suite requires.
 * @param {TestContext} t - Owning test
 * @param {ExecutorHarness} h - Harness
 * @param {ReturnType<ExecutorHarness['executor']>} executor - Worker
 * @param {AsyncDisposable} server - Server
 */
const cleanupLaunch = (t, h, executor, server) => {
  t.after(async () => {
    await executor.stop();
    await server[Symbol.asyncDispose]();
    await h.cleanup();
  });
};
describe('executor with a file project', () => {
  it('runs a job on a snapshot and writes it back only once approved', async t => {
    const h = await createExecutorHarness();
    const server = await createFakeRemote();
    const executor = h.executor({ sourceTools: server.tools });
    cleanupLaunch(t, h, executor, server);
    await mkdir(join(server.dir, 'www'));
    await writeFile(join(server.dir, 'www', 'index.html'), 'v1\n');
    await h.services.fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
    const [type = '', key = ''] = FAKE_HOST_KEY.split(' ');
    await h.services.fileRemotes.pin('web', {
      key: { type, key, fingerprint: 'SHA256:test' },
      by: 'test',
    });
    await h.services.projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: 'www',
      setupCommand:
        'printf "v2\\n" > index.html && printf "new\\n" > added.txt',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'site',
        title: 'Edit the page',
        prompt: 'p',
        provider: 'claude',
      },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.commits, 1);
    assert.equal(done.metadata.pushed, false);
    const proposed =
      /** @type {{ id: string, approvalId: string, files: number }} */ (
        done.metadata.sourceWrite
      );
    assert.equal(proposed.files, 2);
    const untouched = await readFile(
      join(server.dir, 'www', 'index.html'),
      'utf8'
    );
    assert.equal(untouched, 'v1\n', 'nothing is written before the approval');
    const pulls = await h.services.audit.list({ action: 'source.pull' });
    assert.equal(pulls.length, 1, "the executor's pull is audited");
    assert.equal(pulls[0]?.via, 'executor');

    const prompt = await readFile(h.paths.job(job.id).prompt, 'utf8');
    assert.match(prompt, /snapshot of files on a remote server/);

    const approval = await h.services.approvals.get(proposed.approvalId);
    await h.services.approvals.decide(approval.ref, {
      approve: true,
      by: 'owner',
      via: 'web',
      roles: ['owner'],
    });
    const settled = await settleWrites({
      services: h.services,
      paths: h.paths,
      tools: server.tools,
      git: createSourceGit(),
      clock: h.clock,
      log: createLogger({ level: 'silent' }),
      nodeId: h.nodeId,
    });
    assert.deepEqual(
      settled.map(write => write.state),
      ['applied']
    );
    const index = await readFile(join(server.dir, 'www', 'index.html'), 'utf8');
    assert.equal(index, 'v2\n');
    const added = await readFile(join(server.dir, 'www', 'added.txt'), 'utf8');
    assert.equal(added, 'new\n');
  });

  it('hands a reviewer the instructions of the last pull, not those of the work', async t => {
    const h = await createExecutorHarness();
    const server = await createFakeRemote();
    const setupCommand = 'echo theirs > AGENTS.md';
    const path = await fakeReviewPath(h.paths.home, setupCommand);
    const executor = h.executor({
      sourceTools: server.tools,
      env: {
        ...process.env,
        PATH: path,
        HOME: h.paths.home,
        XDG_CONFIG_HOME: join(h.paths.home, '.config'),
      },
    });
    cleanupLaunch(t, h, executor, server);
    await mkdir(join(server.dir, 'www'));
    await writeFile(join(server.dir, 'www', 'AGENTS.md'), 'ours\n');
    await h.services.fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
    const [type = '', key = ''] = FAKE_HOST_KEY.split(' ');
    await h.services.fileRemotes.pin('web', {
      key: { type, key, fingerprint: 'SHA256:test' },
      by: 'test',
    });
    await h.services.projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: 'www',
      setupCommand,
    });
    const input = {
      project: 'site',
      title: 'Edit',
      prompt: 'p',
      provider: /** @type {const} */ ('claude'),
    };
    const ended = ['succeeded', 'failed', 'parked'];
    const work = await h.services.queue.enqueue(input, { by: 'test' });
    await executor.start();
    const done = await waitForState(h.services, work.id, ended);
    assert.equal(done.state, 'succeeded', done.error ?? '');

    // The branch of the snapshots has moved.
    const repo = h.paths.repo('site');
    const ours = git(repo, ['rev-parse', 'vespiary/source:AGENTS.md']);
    const commit = String(done.metadata.commit);
    git(repo, ['update-ref', 'refs/heads/vespiary/source', commit]);
    const review = await h.services.queue.enqueue(
      { ...input, kind: 'review', mode: 'ro', parentId: work.id },
      { by: 'test' }
    );
    await waitForState(h.services, review.id, ended);
    const launch = await readFile(
      join(h.paths.job(review.id).dir, LAUNCH_FILE),
      'utf8'
    );
    assert.deepEqual(JSON.parse(launch).review.instructions, [
      { mode: '100644', id: ours, path: 'AGENTS.md' },
    ]);
  });

  it('keeps file projects away from satellites', async () => {
    const h = await createExecutorHarness();
    await using _server = await createFakeRemote();
    try {
      await h.services.fileRemotes.create({
        name: 'web',
        kind: 'sftp',
        host: 'h',
        user: 'u',
        password: 'p',
      });
      await h.services.projects.create({
        name: 'site',
        sourceKind: 'sftp',
        remote: 'web',
        source: '.',
      });
      await h.services.queue.enqueue(
        { project: 'site', title: 't', prompt: 'p', provider: 'claude' },
        { by: 'test' }
      );
      await h.services.nodes.register({
        id: 'sat',
        name: 'sat',
        role: 'satellite',
        version: '1',
      });
      const forSatellite = await h.services.queue.lease({
        nodeId: 'sat',
        noFileProjects: true,
      });
      assert.equal(forSatellite, null);
      const forMember = await h.services.queue.lease({ nodeId: 'member' });
      assert.ok(forMember);
    } finally {
      await h.cleanup();
    }
  });
});
