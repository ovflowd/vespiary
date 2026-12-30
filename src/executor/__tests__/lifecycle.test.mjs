import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import {
  cleanupExecutors,
  waitForStateRemoval,
  createExecutorHarness,
  createSourceRepo,
  git,
  isAlive,
  waitForState,
} from '#test/executor.mjs';
import { writeReviewDependency } from '#test/review-dependency.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { pushJob } from '../push-job.mjs';
import { stateFile } from '../state.mjs';

describe('executor lifecycle', () => {
  it('has no capacity on a node without the agents capability', async t => {
    const h = await createExecutorHarness();
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const before = await executor.status();
    assert.ok(before.capacity > 0, 'an unregistered node runs agents');
    await h.services.nodes.register({
      id: h.ctx.nodeId,
      name: 'files-only',
      role: 'standalone',
      version: '1',
      capabilities: ['files'],
    });
    const after = await executor.status();
    assert.equal(after.capacity, 0);
    assert.equal(after.jobCapacity.source, 'capabilities');
  });

  it('says which limit it leases by: its own cluster.capacity, else swarm.maxConcurrentJobs', async t => {
    const h = await createExecutorHarness({ maxConcurrentJobs: 3 });
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const settings = await executor.status();
    assert.equal(settings.capacity, 3);
    assert.deepEqual(settings.jobCapacity, {
      limit: 3,
      source: 'settings',
      node: null,
      settings: 3,
      runnerSlots: 0,
    });
    h.ctx.config.cluster.capacity = 2;
    const node = await executor.status();
    assert.equal(node.capacity, 2);
    assert.deepEqual(node.jobCapacity, {
      limit: 2,
      source: 'node',
      node: 2,
      settings: 3,
      runnerSlots: 0,
    });
  });

  it('runs a rw job on a git project end to end: worktree, agent, usage, commit, push, cleanup', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
      setupCommand: 'echo generated > setup-output.txt',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Add a file',
        prompt: 'Please do the thing.',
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
    assert.equal(done.resultSummary, 'Done: all good.');
    assert.equal(done.metadata.sessionId, 'sess-1');
    assert.equal(done.metadata.committed, true);
    assert.equal(done.metadata.pushed, true);
    assert.equal(done.metadata.commits, 1);

    const branch = `vespiary/${job.id}`;
    assert.equal(git(source, ['rev-parse', branch]), done.metadata.commit);
    assert.match(
      git(source, ['log', '-1', '--format=%B', branch]),
      new RegExp(`Vespiary-Job: ${job.id}`)
    );
    assert.equal(
      git(source, ['show', `${branch}:setup-output.txt`]),
      'generated'
    );

    const files = h.paths.job(job.id);
    const output = await readFile(files.output, 'utf8');
    const args = JSON.parse(output.split('\n')[0] ?? '{}');
    assert.equal(args.cwd, h.paths.worktree('demo', job.id));
    assert.ok(
      args.env.includes('VESPIARY_TOKEN'),
      'agent gets its token through the environment'
    );
    assert.ok(
      !args.argv.some((/** @type {string} */ arg) => arg.startsWith('vsp_')),
      'no token on argv'
    );
    const prompt = await readFile(files.prompt, 'utf8');
    assert.match(prompt, /never set GIT_DIR/);
    assert.match(prompt, /Please do the thing\./);
    const result = await readFile(files.result, 'utf8');
    assert.equal(result, 'Done: all good.\n');

    const usage = await h.services.usage.summary({
      by: 'model',
      jobId: job.id,
    });
    assert.deepEqual(
      usage.map(row => [
        row.key,
        row.inputTokens,
        row.outputTokens,
        row.cacheReadTokens,
        row.costUsd,
      ]),
      [['claude-sonnet-5', 1500, 300, 40, 0.25]]
    );

    // The job is succeeded once the queue has the result; the executor cleans
    // up right after.
    await waitUntil(
      async () => {
        const status = await executor.status();
        return !status.jobs.some(tracked => tracked.id === job.id);
      },
      { what: 'the executor to let the job go' }
    );
    const stateLeft = await pathExists(stateFile(h.paths, job.id));
    assert.equal(stateLeft, false, 'state file with the lease token is gone');
    const mcpLeft = await pathExists(join(files.dir, 'mcp.json'));
    assert.equal(mcpLeft, false, 'MCP config with the token is gone');
    const scratchLeft = await pathExists(files.scratch);
    assert.equal(scratchLeft, false);
    const tokens = await h.services.tokens.list();
    assert.equal(
      tokens.filter(token => token.scope === `job:${job.id}`).length,
      0,
      'job token revoked'
    );
  });

  for (const [by, tools] of /** @type {const} */ ([
    ['person:ada', true],
    ['ci-repair', false],
  ])) {
    it(`a read-only job of ${by} has a gate and ${tools ? '' : 'no '}tools`, async t => {
      const h = await createExecutorHarness();
      const source = await createSourceRepo();
      h.track(source);
      const executor = h.executor();
      cleanupExecutors(t, h, executor);
      const project = await h.services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: `file://${source}`,
      });
      const { id } = await h.services.queue.enqueue(
        {
          project: project.id,
          title: 'Look',
          prompt: 'Why?',
          mode: 'ro',
          provider: 'claude',
        },
        { by }
      );
      await executor.start();
      const done = await waitForState(h.services, id, ['succeeded', 'failed']);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      const output = await readFile(h.paths.job(id).output, 'utf8');
      const { argv, env } = JSON.parse(output.split('\n')[0]);
      assert.equal(env.includes('VESPIARY_TOKEN'), tools);
      assert.equal(argv.includes('--mcp-config'), tools);
      // Without tools the gate is all that needs a file of settings.
      assert.ok(argv.includes('--settings'));
    });
  }

  it("reports the model that did the work, not the CLI's helper", async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const result = {
      type: 'result',
      subtype: 'success',
      result: 'Done.',
      modelUsage: {
        'claude-opus-5-6': { inputTokens: 9000, outputTokens: 12_000 },
        'claude-haiku-4-5-20251001': { inputTokens: 900, outputTokens: 150 },
      },
    };
    await writeFile(h.linesFile, `${JSON.stringify(result)}\n`);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Job', prompt: 'Go.', provider: 'claude' },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.model, null);
    assert.equal(done.metadata.model, 'claude-opus-5-6');
    const [run] = await h.services.usage.defaultRuns('claude');
    assert.equal(run?.model, 'claude-opus-5-6');
  });

  it('explains a local commit and pushes it later without rerunning the job', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const project = await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      autoPush: true,
      setupCommand: 'echo generated > setup-output.txt',
    });
    assert.equal(project.pushBranches, false);
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
      { by: 'test' }
    );
    await assert.rejects(pushJob(h.ctx, job.id), /no unpushed commit/);
    await executor.start();
    const done = await waitForState(h.services, job.id, ['succeeded']);
    assert.equal(done.pushSkipped, 'project-disabled');
    assert.equal(done.pushError, null);
    const result = await h.services.jobs.readResult(job.id);
    assert.match(result ?? '', /keeps branches local/);
    // The remote accepted the object but the database write failed.
    const record = t.mock.method(h.services.jobs, 'recordPush', () => {
      throw new Error('recording failed');
    });
    await assert.rejects(pushJob(h.ctx, job.id), /recording failed/);
    record.mock.restore();
    assert.equal(
      git(source, ['rev-parse', `vespiary/${job.id}`]),
      done.metadata.commit
    );
    const sent = await pushJob(h.ctx, job.id);
    assert.equal(sent.metadata.pushed, true);
    assert.equal(sent.pushSkipped, null);
    const repeated = await pushJob(h.ctx, job.id);
    assert.deepEqual(repeated.metadata, sent.metadata);
  });

  it('a job whose push is rejected still succeeds, with the reason as its pushError', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const hook = join(source, '.git', 'hooks', 'pre-receive');
    await writeFile(
      hook,
      '#!/bin/sh\necho "GH013: Commits must have verified signatures. https://user:leaked@example.org ghp_leaked PRIVATE-TOKEN: leaked Bearer leaked arbitrary-leaked" >&2\nexit 1\n'
    );
    await chmod(hook, 0o755);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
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
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.committed, true);
    assert.equal(done.metadata.pushed, false);
    const pin = `refs/vespiary/unpushed/${job.id}/${done.metadata.commit}`;
    assert.equal(
      git(h.paths.repo('demo'), ['rev-parse', pin]),
      done.metadata.commit
    );
    assert.match(
      done.pushError ?? '',
      /pre-receive hook declined.*GH013: Commits must have verified signatures/
    );
    assert.doesNotMatch(JSON.stringify(done.metadata), /leaked/);
    assert.equal(
      git(source, ['branch', '--list', `vespiary/${job.id}`]),
      '',
      'the branch never reached the remote'
    );
    assert.equal(done.pushSkipped, null);
    await assert.rejects(pushJob(h.ctx, job.id), /GH013/);
    const rejected = await h.services.jobs.get(job.id);
    assert.doesNotMatch(JSON.stringify(rejected.metadata), /leaked/);
    for (const [message, expected] of /** @type {const} */ ([
      [
        'refusing to allow a GitHub App to create or update workflow .github/workflows/test.yml without workflows permission',
        /Workflows read and write.*workflow.*test.yml/,
      ],
      [
        'GH006: Protected branch update failed. Changes must be made through a pull request.',
        /GH006: Protected branch.*pull request/,
      ],
    ])) {
      await writeFile(hook, `#!/bin/sh\necho "${message}" >&2\nexit 1\n`);
      await assert.rejects(pushJob(h.ctx, job.id), expected);
      const refused = await h.services.jobs.get(job.id);
      assert.equal(refused.metadata.commit, done.metadata.commit);
      assert.match(refused.pushError ?? '', expected);
    }
    // Work is called saved only while this node holds its commit.
    const held = await h.services.jobs.get(job.id);
    assert.match(held.pushError ?? '', /^The work is saved on node \S+ but/);
    const clone = h.paths.repo('demo');
    await rename(clone, `${clone}.away`);
    await assert.rejects(pushJob(h.ctx, job.id), {
      message: 'the original project clone is unavailable',
    });
    git(source, ['clone', '--quiet', source, clone]);
    await assert.rejects(pushJob(h.ctx, job.id), {
      message: /^git cat-file failed/,
    });
    const lost = await h.services.jobs.get(job.id);
    assert.doesNotMatch(lost.pushError ?? '', /saved on node/);
    await rm(clone, { recursive: true });
    await rename(`${clone}.away`, clone);
    await chmod(hook, 0o644);
    const sent = await pushJob(h.ctx, job.id);
    assert.equal(git(h.paths.repo('demo'), ['for-each-ref', pin]), '');
    assert.equal(sent.pushError, null);
    assert.equal(sent.metadata.pushed, true);
  });

  for (const [legacy, landed] of [
    [false, false],
    [true, false],
    [false, true],
  ]) {
    it(`recovers a ${legacy ? 'legacy' : 'managed'} Fix when the remote parent ${landed ? 'landed' : 'moved'}`, async t => {
      const h = await createExecutorHarness();
      const source = await createSourceRepo();
      h.track(source);
      const executor = h.executor();
      cleanupExecutors(t, h, executor);
      await h.services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: `file://${source}`,
        pushBranches: false,
        setupCommand: 'echo work > changes',
      });
      const job = await h.services.queue.enqueue(
        { project: 'demo', title: 'Fix', prompt: 'Go.', provider: 'claude' },
        { by: 'test' }
      );
      await executor.start();
      const done = await waitForState(h.services, job.id, ['succeeded']);
      const root = 'j_0000000000000000000001';
      const parent = legacy ? `vespiary/${root}-r2` : `vespiary/${root}`;
      git(source, ['switch', '-c', parent]);
      if (!landed) {
        git(source, ['commit', '--allow-empty', '-m', 'refresh']);
      }
      const refreshed = git(source, ['rev-parse', 'HEAD']);
      git(source, ['switch', 'main']);
      // As a continuation is queued: it names its series.
      await h.store.run(
        'UPDATE jobs SET branch=?, review_root=?, review_series_id=? WHERE id=?',
        [parent, legacy ? null : root, root, job.id]
      );
      const sent = await pushJob(h.ctx, job.id);
      assert.equal(sent.branch, `vespiary/${job.id}-r1`);
      assert.equal(sent.metadata.landedTip, landed ? refreshed : undefined);
      assert.equal(
        git(source, ['rev-parse', String(sent.branch)]),
        done.metadata.commit
      );
      assert.equal(git(source, ['rev-parse', parent]), refreshed);
    });
  }

  it('a clean push clears the push error an earlier run left', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
      setupCommand: 'echo generated > setup-output.txt',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Add a file',
        prompt: 'Go.',
        provider: 'claude',
        metadata: { gitError: 'GH013: an earlier run was rejected' },
      },
      { by: 'test' }
    );
    assert.match(job.pushError ?? '', /GH013/);
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.pushed, true);
    assert.equal(done.metadata.gitError, null);
    assert.equal(done.pushError, null);
  });

  it('refuses a tracked workspace node_modules link before npm can delete sibling files', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const sibling = h.paths.job('j_sibling').dir;
    await mkdir(sibling, { recursive: true });
    const marker = join(sibling, 'marker');
    await writeFile(marker, 'kept');
    await writeFile(join(source, 'package.json'), '{"workspaces":["pkg"]}');
    await writeFile(
      join(source, 'package-lock.json'),
      '{"lockfileVersion":3,"packages":{"":{},"pkg":{"name":"pkg"},"node_modules/pkg":{"resolved":"pkg","link":true}}}'
    );
    await mkdir(join(source, 'pkg'));
    await writeFile(join(source, 'pkg/package.json'), '{"name":"pkg"}');
    await symlink(sibling, join(source, 'pkg/node_modules'));
    git(source, ['add', '-f', '.']);
    git(source, ['commit', '-m', 'linked workspace']);
    const project = await h.services.projects.create({
      name: 'local',
      sourceKind: 'path',
      source,
    });
    t.mock.method(h.services.projects, 'get', async () => ({
      ...project,
      reviewInstall: true,
    }));
    const review = await h.services.queue.enqueue(
      {
        project: 'local',
        title: 'Review',
        prompt: 'Review',
        kind: 'review',
        mode: 'ro',
        provider: 'claude',
      },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, review.id, [
      'failed',
      'parked',
      'succeeded',
    ]);
    const content = await readFile(marker, 'utf8');
    assert.equal(content, 'kept');
    assert.match(done.error ?? '', /unsafe review install input/);
  });

  it('records unsaved detached edits on the completed review', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'local',
      sourceKind: 'path',
      source,
      setupCommand: 'echo unsaved > edit',
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'local',
        title: 'Review',
        prompt: 'Read only.',
        provider: 'claude',
        kind: 'review',
      },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
    ]);
    assert.match(done.pushError ?? '', /Detached HEAD.*uncommitted changes/);
    assert.equal(done.metadata.commit, undefined);
  });

  it('installs dev dependencies for a read-only review in a detached worktree and makes no commit', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    await writeReviewDependency(source);
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'local dependency']);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'local',
      sourceKind: 'path',
      reviewInstall: true,
      source,
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'local',
        title: 'Look around',
        prompt: 'Read only.',
        provider: 'claude',
        mode: 'ro',
        kind: 'review',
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
    assert.equal(done.metadata.commit, undefined);
    const worktree = h.paths.worktree('local', job.id);
    const installed = await pathExists(
      join(worktree, 'node_modules/tiny/package.json')
    );
    assert.ok(installed);
    const shared = await pathExists(join(source, 'node_modules'));
    assert.equal(shared, false);
    assert.equal(
      git(worktree, ['rev-parse', 'HEAD']),
      git(source, ['rev-parse', 'main'])
    );
    assert.equal(git(source, ['branch', '--list', `vespiary/${job.id}`]), '');
  });

  it('fails jobs it can never run without retrying them', async t => {
    const h = await createExecutorHarness();
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'plain',
      sourceKind: 'path',
      source: '/nonexistent/vespiary-folder',
    });
    const missing = await h.services.queue.enqueue(
      {
        project: 'plain',
        title: 'x',
        prompt: 'x',
        provider: 'claude',
        maxAttempts: 3,
      },
      { by: 'test' }
    );
    await h.services.settings.update('providers', {
      perplexity: { enabled: true },
    });
    const research = await h.services.queue.enqueue(
      {
        project: 'plain',
        title: 'y',
        prompt: 'y',
        provider: 'perplexity',
        mode: 'ro',
        maxAttempts: 3,
      },
      { by: 'test' }
    );
    // Simulate an incompatible job persisted before enqueue validated roles.
    await h.store.run("UPDATE jobs SET mode = 'rw' WHERE id = ?", [
      research.id,
    ]);
    await h.services.settings.update('providers', {
      grok: { command: '/nonexistent/grok', via: 'auto', model: null },
      opencode: { command: process.execPath },
    });
    const grok = await h.services.queue.enqueue(
      {
        project: 'plain',
        title: 'z',
        prompt: 'z',
        provider: 'grok',
        maxAttempts: 3,
      },
      { by: 'test' }
    );
    await executor.start();
    const first = await waitForState(h.services, missing.id, [
      'failed',
      'parked',
      'succeeded',
    ]);
    assert.equal(first.state, 'failed');
    assert.equal(first.attempts, 1);
    assert.match(first.error ?? '', /missing/);
    const second = await waitForState(h.services, research.id, [
      'failed',
      'parked',
      'succeeded',
    ]);
    assert.equal(second.state, 'failed');
    assert.match(second.error ?? '', /read-only|tool/i);
    const fallback = await waitForState(h.services, grok.id, [
      'failed',
      'parked',
      'succeeded',
    ]);
    assert.equal(fallback.state, 'failed');
    assert.equal(fallback.attempts, 1);
    assert.match(fallback.error ?? '', /through OpenCode needs a model/);
  });

  it('leaves jobs with Git hooks in the queue without an agent user, but not those that never push', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await h.services.nodes.register({
      id: h.ctx.nodeId,
      name: 'alone',
      role: 'standalone',
      version: '1',
    });
    await h.services.settings.update('gitPolicy', {
      prePush: [{ command: ['npm', 'run', 'lint'] }],
    });
    /** @type {string[]} */
    const ids = [];
    for (const name of ['pushed', 'local']) {
      await h.services.projects.create({
        name,
        sourceKind: 'git',
        source: `file://${source}`,
        pushBranches: name === 'pushed',
      });
      const job = await h.services.queue.enqueue(
        { project: name, title: name, prompt: 'x', provider: 'claude' },
        { by: 'test' }
      );
      ids.push(job.id);
    }
    const [pushed = '', local = ''] = ids;
    await executor.start();
    const done = await waitForState(h.services, local, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const waiting = await h.services.jobs.get(pushed);
    assert.deepEqual(
      [waiting.state, waiting.attempts, waiting.error],
      ['queued', 0, null]
    );
    const nodes = await h.services.nodes.list();
    const hold = await h.services.queue.jobHold(pushed, nodes);
    assert.equal(
      hold,
      'no matching node has the agent user that Git hooks need'
    );
  });

  it('retries a crashing agent and parks the job after maxAttempts', async t => {
    const h = await createExecutorHarness({
      agentEnv: { FAKE_AGENT_CRASH: '1' },
    });
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Crash',
        prompt: 'x',
        provider: 'claude',
        maxAttempts: 2,
      },
      { by: 'test' }
    );
    await executor.start();
    const parked = await waitForState(h.services, job.id, [
      'parked',
      'failed',
      'succeeded',
    ]);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.attempts, 2);
    assert.match(parked.error ?? '', /SIGKILL/);
    const requeued = h
      .eventsOf('job.requeued')
      .filter(event => event.subjectId === job.id);
    assert.equal(requeued.length, 1);
  });

  for (const [diagnostic, expected] of /** @type {const} */ ([
    ['Error: 429 Too Many Requests (rate limit)', /rate limited/],
    ['Not logged in · Please run /login', /Authentication failed/],
    ['registry HTTP 401 Unauthorized: missing OAuth token', null],
  ])) {
    it(`handles account health for ${diagnostic}`, async t => {
      const h = await createExecutorHarness({
        agentEnv: {
          FAKE_AGENT_EXIT: '1',
          FAKE_AGENT_STDERR: diagnostic,
        },
      });
      const source = await createSourceRepo();
      h.track(source);
      const executor = h.executor();
      cleanupExecutors(t, h, executor);
      const account = await reviewedAccount(h.services, {
        provider: 'claude',
        label: 'main',
        authKind: 'api_key',
        secret: 'sk-ant-test',
      });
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
      if (!expected) {
        const failed = await waitForState(h.services, job.id, [
          'failed',
          'parked',
        ]);
        assert.equal(failed.attempts, 1);
        const healthy = await h.services.accounts.get(account.id);
        assert.equal(healthy.lastError, null);
        return;
      }
      await waitUntil(() => h.eventsOf('job.requeued').length > 0, {
        what: 'account requeue',
      });
      const done = await h.services.jobs.get(job.id);
      assert.equal(done.state, 'queued');
      assert.equal(done.attempts, 0);
      assert.equal(done.metadata.usedAccountId, account.id);
      assert.equal(done.metadata.usedAccountLabel, account.label);
      const after = await h.services.accounts.get(account.id);
      assert.match(after.lastError ?? '', expected);
    });
  }

  it('requeues a usage-limited job without using a retry, cools the account to the reset and holds the queue', async t => {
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
    cleanupExecutors(t, h, executor);
    const account = await reviewedAccount(h.services, {
      provider: 'claude',
      label: 'main',
      authKind: 'api_key',
      secret: 'sk-ant-test',
    });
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
      () =>
        h
          .eventsOf('alert')
          .some(event => event.data.kind === 'executor.provider_exhausted'),
      { what: 'the provider exhausted alert' }
    );
    const queued = await h.services.queue.list({ state: 'queued' });
    assert.deepEqual(
      queued.map(item => [item.id, item.attempts]),
      [[job.id, 0]]
    );
    const [requeued] = h.eventsOf('job.requeued');
    assert.equal(requeued?.data.reason, 'usage_limit');
    const after = await h.services.accounts.get(account.id);
    assert.equal(after.cooldownUntil, Date.UTC(2026, 0, 3));
    assert.match(after.lastError ?? '', /usage limit: .*weekly limit/);
    const [exhausted, ...more] = h
      .eventsOf('alert')
      .filter(event => event.data.kind === 'executor.provider_exhausted');
    assert.equal(more.length, 0);
    assert.match(
      String(exhausted?.data.text),
      /Every claude account .* resets 2026-01-03 00:00 UTC/
    );
  });

  it('stops the cancelled agent and recovers its edits on an immediate rerun', async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const pidfile = join(h.paths.home, 'agent.pid');
    await h.agentEnv({
      FAKE_AGENT_SLEEP_MS: '30000',
      FAKE_AGENT_PIDFILE: pidfile,
    });
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Long', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    await waitUntil(() => pathExists(pidfile), { what: 'agent pidfile' });
    const pidText = await readFile(pidfile, 'utf8');
    const agentPid = Number(pidText.trim());
    assert.ok(isAlive(agentPid));
    await writeFile(
      join(h.paths.worktree('demo', job.id), 'unfinished.txt'),
      'work in progress'
    );
    await h.services.queue.cancel(job.id, { by: 'test' });
    const copy = await h.services.queue.rerun(job.id, { by: 'test' });
    await waitUntil(async () => !isAlive(agentPid), { what: 'agent to exit' });
    await waitForStateRemoval(stateFile(h.paths, job.id), {
      what: 'executor cleanup',
    });
    const final = await h.services.jobs.get(job.id);
    assert.equal(final.state, 'cancelled');
    const statusText = await readFile(h.paths.job(job.id).status, 'utf8');
    const status = JSON.parse(statusText);
    assert.equal(status.reason, 'cancelled');
    assert.equal(final.metadata.commit, undefined);
    assert.equal(final.metadata.gatePassed, undefined);
    assert.equal(final.metadata.pushed, undefined);
    await waitForState(h.services, copy.id, ['running']);
    const contents = await readFile(
      join(h.paths.worktree('demo', copy.id), 'unfinished.txt'),
      'utf8'
    );
    assert.equal(contents, 'work in progress');
    const prompt = await readFile(h.paths.job(copy.id).prompt, 'utf8');
    assert.match(prompt, /cancelled.*unchecked/);
    await h.services.queue.cancel(copy.id, { by: 'test' });
    await waitForStateRemoval(stateFile(h.paths, copy.id), {
      what: 'copy cleanup',
    });
  });
});
