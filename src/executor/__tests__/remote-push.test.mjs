import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createNodeOps } from '#cluster/node-ops.mjs';
import { createTunnelHub } from '#cluster/tunnel/hub.mjs';
import { OP_PARAMS, OP_RESULTS } from '#cluster/tunnel/protocol.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  cleanupExecutors,
} from '#test/executor.mjs';
import { useTestJail } from '#test/git-jail.mjs';
import { waitUntil } from '#test/wait.mjs';

import { dropJail } from '../git-jail/index.mjs';
import { gitEnvironmentFrom, recoveryRef, writePack } from '../git.mjs';
import { repositoryIdentity } from '../publish.mjs';
import { pushJob, servePushes } from '../push-job.mjs';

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

for (const [legacy, agentUser] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
]) {
  it(`publishes the satellite recovery ref without a primary checkout (custom branch: ${legacy}, agent user: ${agentUser})`, async t => {
    const h = await createExecutorHarness();
    cleanupExecutors(t, h, h.executor());
    const source = await createSourceRepo();
    h.track(source);
    const project = await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      defaultBranch: 'main',
    });
    const cwd = h.ctx.paths.repo(project.name);
    git(source, ['clone', project.source, cwd]);
    const options = { cwd, env: gitEnvironmentFrom(process.env) };
    const identity = await repositoryIdentity(project, options);
    const { queue } = h.services;
    const job = await queue.enqueue(
      { project: project.id, title: 'Edit', prompt: 'Go' },
      { by: 'test' }
    );
    const lease = await queue.lease({ nodeId: h.ctx.nodeId });
    assert.ok(lease);
    await queue.markRunning(job.id, lease.leaseToken, {
      branch: legacy ? 'custom' : `vespiary/${job.id}`,
    });
    await writeFile(join(cwd, 'new'), randomBytes(1100000));
    git(cwd, ['add', 'new']);
    git(cwd, ['commit', '-qm', 'saved only here']);
    const commit = git(cwd, ['rev-parse', 'HEAD']);

    await queue.complete(job.id, lease.leaseToken, {
      resultText: 'done',
      metadata: {
        commit,
        commits: 1,
        pushed: false,
        repositoryIdentity: identity,
      },
    });
    if (agentUser) {
      const { paths } = h.ctx;
      await useTestJail(paths);

      try {
        // The daemon enforces the limit before a tunnel chunk can be read.
        await assert.rejects(
          writePack(commit, options, join(paths.home, 'limited.pack'), 1024),
          /exceeds the transfer limit/
        );
      } finally {
        dropJail(paths);
      }
    }
    const primary = {
      ...h.ctx,
      nodeId: 'primary',
      paths: { ...h.ctx.paths, repo: () => `${source}-absent` },
    };
    const hub = createTunnelHub(primary, /** @type {any} */ ({}));
    t.after(() => hub.close());
    const ops = /** @type {any} */ (createNodeOps(h.ctx));
    t.mock.method(hub, 'connected', () => true);
    let corrupt = false;
    /** @type {typeof hub.call} */
    const call = async (node, op, params) => {
      assert.equal(node, h.ctx.nodeId);
      assert.equal(op, 'git.saved');
      // Only the satellite runs jobs as a separate user. Jail registration
      // is process-wide, so scope it to the satellite end of the tunnel.
      if (agentUser) {
        await useTestJail(h.ctx.paths);
      }
      let response;
      try {
        response = await ops[op](OP_PARAMS[op].parse(params));
      } finally {
        if (agentUser) {
          dropJail(h.ctx.paths);
        }
      }
      if (params?.offset === 0 && response.data) {
        const first = Buffer.from(response.data, 'base64');
        assert.equal(first.length, 1024 * 1024);
        assert.equal(first.toString('ascii', 0, 4), 'PACK');
      }
      if (corrupt && response.data) {
        response.data = `AAAA${response.data.slice(4)}`;
      }
      return OP_RESULTS[op].parse(response);
    };
    t.mock.method(hub, 'call', call);
    await assert.rejects(pushJob(primary, job.id), /saved job ref/);
    await recoveryRef(options, job.id, commit);
    git(cwd, ['commit', '--allow-empty', '-qm', 'newer']);

    if (!legacy) {
      corrupt = true;
      await assert.rejects(pushJob(primary, job.id), /pack|bundle/i);
      assert.equal(git(source, ['branch', '--list', `vespiary/${job.id}`]), '');
      corrupt = false;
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
