import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

import { createProject } from '#test/services.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { by, queueSuite } from './queue-fixture.mjs';

/** @import { createTestServices } from '#test/services.mjs' */
/** @import { Project } from '../types.d.ts' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
/** @type {Project} */
let project;

queueSuite(
  enqueue => {
    it('skips a provider at its per-node limit and leases the next job', async () => {
      await enqueue('local one', {
        provider: 'ollama',
        model: 'qwen:8b',
        priority: 9,
      });
      await enqueue('local two', {
        provider: 'ollama',
        model: 'qwen:8b',
        priority: 8,
      });
      await enqueue('hosted', { provider: 'codex' });
      const limits = { ollama: 1 };
      const first = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: limits,
      });
      assert.equal(first?.title, 'local one');
      const second = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: limits,
      });
      assert.equal(second?.title, 'hosted');
      const other = await t.services.queue.lease({
        nodeId: 'n2',
        providerLimits: limits,
      });
      assert.equal(other?.title, 'local two');
    });

    it('never leases a provider whose per-node limit is 0', async () => {
      await enqueue('mlx job', {
        provider: 'mlx',
        model: 'mlx-community/Qwen',
        priority: 9,
      });
      await enqueue('hosted', { provider: 'codex' });
      const linux = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: { mlx: 0 },
      });
      assert.equal(linux?.title, 'hosted');
      const none = await t.services.queue.lease({
        nodeId: 'n1',
        providerLimits: { mlx: 0 },
      });
      assert.equal(none, null);
      const mac = await t.services.queue.lease({
        nodeId: 'mac',
        providerLimits: { mlx: 1 },
      });
      assert.equal(mac?.title, 'mlx job');
    });

    it('rejects an MLX review pinned to a known Intel Mac', async () => {
      const { nodes } = t.services;
      await nodes.register({
        id: 'mac',
        name: 'mac',
        role: 'member',
        version: '0',
        platform: 'darwin',
        capabilities: ['agents'],
      });
      const target = {
        nodeAffinity: 'mac',
        provider: 'mlx',
        model: 'mlx-community/Qwen',
        kind: /** @type {const} */ ('review'),
        mode: /** @type {const} */ ('ro'),
      };
      await nodes.heartbeat('mac', { stats: { arch: 'x64' } });
      await assert.rejects(enqueue('Intel', target), {
        code: 'E_INVALID',
        message: /cannot run mlx jobs/,
      });
      await nodes.heartbeat('mac', { stats: { arch: 'arm64' } });
      const job = await enqueue('Apple silicon', target);
      assert.equal(job.provider, 'mlx');
    });

    it('keeps a Mac-pinned Ollama job leaseable when a client switches to Claude', async () => {
      const { nodes, queue } = t.services;
      await nodes.register({
        id: 'mac',
        name: 'mac',
        role: 'member',
        version: '0',
        platform: 'darwin',
        capabilities: ['agents'],
      });
      const job = await enqueue('pinned', {
        nodeAffinity: 'mac',
        provider: 'ollama',
        model: 'qwen:8b',
      });
      await assert.rejects(
        queue.setModel(
          job.id,
          { provider: 'claude', model: null, effort: null },
          by
        ),
        { code: 'E_INVALID' }
      );
      const linux = await queue.lease({ nodeId: 'linux' });
      assert.equal(linux, null);
      const local = await queue.lease({ nodeId: 'mac' });
      assert.equal(local?.id, job.id);
      assert.equal(local?.provider, 'ollama');
    });

    it('leases a Mac local-model jobs only, whatever limits it sends', async () => {
      await enqueue('claude job', { provider: 'claude', priority: 9 });
      await enqueue('ollama job', { provider: 'ollama', model: 'qwen:8b' });
      await t.services.nodes.register({
        id: 'mac',
        name: 'mac',
        role: 'member',
        version: '0',
        platform: 'darwin',
        capabilities: ['agents'],
      });
      const local = await t.services.queue.lease({ nodeId: 'mac' });
      assert.equal(local?.title, 'ollama job');
      const none = await t.services.queue.lease({
        nodeId: 'mac',
        providerLimits: { claude: 5 },
      });
      assert.equal(none, null, 'a Mac never takes a claude job');
      const linux = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(linux?.title, 'claude job');
    });

    it('leases the first eligible job and honours labels, affinity, capacity and draining', async () => {
      await enqueue('gpu', { labels: ['gpu'], priority: 9 });
      await enqueue('pinned', { nodeAffinity: 'n2', priority: 8 });
      await enqueue('plain');
      const first = await t.services.queue.lease({ nodeId: 'n1', labels: [] });
      assert.equal(first?.title, 'plain');
      assert.equal(first?.state, 'leased');
      assert.equal(first?.leaseNode, 'n1');
      assert.equal(typeof first?.leaseToken, 'string');
      assert.equal(first?.leaseExpiresAt, t.clock.now() + 60_000);
      const none = await t.services.queue.lease({ nodeId: 'n1', labels: [] });
      assert.equal(none, null);
      const gpu = await t.services.queue.lease({
        nodeId: 'n1',
        labels: ['gpu'],
      });
      assert.equal(gpu?.title, 'gpu');
      const full = await t.services.queue.lease({ nodeId: 'n2', capacity: 0 });
      assert.equal(full, null);
      await t.services.nodes.register({
        id: 'n2',
        name: 'two',
        role: 'member',
        version: '0',
      });
      await t.services.nodes.setDraining('n2', true, by);
      const draining = await t.services.queue.lease({ nodeId: 'n2' });
      assert.equal(draining, null);
      await t.services.nodes.setDraining('n2', false, by);
      const pinned = await t.services.queue.lease({
        nodeId: 'n2',
        capacity: 1,
      });
      assert.equal(pinned?.title, 'pinned');
      const [leasedEvent] = t.eventsOf('job.leased');
      assert.equal(leasedEvent?.data.nodeId, 'n1');
      assert.equal(leasedEvent?.data.attempt, 1);
      assert.ok(Number(leasedEvent?.data.maxAttempts) > 0);
    });

    it('labels a GPU job and its project labels, and runs one GPU job at a time on a node', async () => {
      const gpuJob = await enqueue('train', { gpu: true, labels: ['big'] });
      assert.deepEqual(gpuJob.labels.toSorted(), ['big', 'gpu']);
      await enqueue('tune', { labels: ['gpu'] });
      await enqueue('lint');
      await t.services.projects.update(project.id, { labels: ['linux'] });
      const fromProject = await enqueue('build');
      assert.deepEqual(fromProject.labels, ['linux']);

      const node = { nodeId: 'n_gpu', labels: ['gpu', 'big', 'linux'] };
      const first = await t.services.queue.lease({ ...node, gpuCapacity: 1 });
      assert.equal(first?.title, 'train');
      const second = await t.services.queue.lease({ ...node, gpuCapacity: 1 });
      assert.equal(second?.title, 'lint', 'the GPU job waits for the GPU');
      const third = await t.services.queue.lease({ ...node, gpuCapacity: 2 });
      assert.equal(third?.title, 'tune', 'a second GPU slot takes it');
      const other = await t.services.queue.lease({
        nodeId: 'n_other',
        labels: ['gpu'],
        gpuCapacity: 1,
      });
      assert.equal(other, null, "the project's label keeps build off it");
      const build = await t.services.queue.lease({ ...node, gpuCapacity: 0 });
      assert.equal(build?.title, 'build');
    });

    it("keeps concurrent leases within the node's capacity and repeats a request's lease", async () => {
      for (let i = 0; i < 8; i++) {
        await enqueue(`job-${i}`);
      }
      const racing = Array.from({ length: 8 }, () =>
        t.services.queue.lease({ nodeId: 'n_race', capacity: 2 })
      );
      const leased = await Promise.all(racing);
      assert.equal(leased.filter(Boolean).length, 2);

      const retries = Array.from({ length: 4 }, () =>
        t.services.queue.lease({
          nodeId: 'n_retry',
          capacity: 5,
          requestId: 'req-1',
        })
      );
      const repeated = await Promise.all(retries);
      const ids = new Set(repeated.map(job => job?.id));
      assert.equal(ids.size, 1, 'every retry of one request gets the same job');
      const fresh = await t.services.queue.lease({
        nodeId: 'n_retry',
        capacity: 5,
        requestId: 'req-2',
      });
      assert.ok(fresh && !ids.has(fresh.id));
    });

    it('finds an eligible job behind any number of jobs this node cannot take', async () => {
      const other = await createProject(t.services, 'other');
      for (let i = 0; i < 60; i++) {
        await enqueue(`gpu-${i}`, { labels: ['gpu'], priority: 5 });
      }
      for (let i = 0; i < 60; i++) {
        await t.services.queue.enqueue(
          {
            project: other.name,
            title: `other-${i}`,
            prompt: 'p',
            priority: 5,
          },
          by
        );
      }
      await enqueue('cpu');
      const leased = await t.services.queue.lease({
        nodeId: 'n_cpu',
        labels: ['arm'],
        projects: [project.id],
      });
      assert.equal(leased?.title, 'cpu');
    });

    it('never leases one job twice under concurrency', async () => {
      for (let i = 0; i < 5; i++) {
        await enqueue(`job-${i}`);
      }
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          t.services.queue.lease({ nodeId: `n${index % 3}` })
        )
      );
      const ids = results.filter(Boolean).map(job => job?.id);
      assert.equal(ids.length, 5);
      assert.equal(new Set(ids).size, 5);
    });

    it('runs a job to success with heartbeats, fenced by the lease token', async () => {
      await enqueue('a');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      const token = leased.leaseToken;
      t.clock.advance(30_000);
      const beat = await t.services.queue.heartbeat(leased.id, token);
      assert.equal(beat.leaseExpiresAt, t.clock.now() + 60_000);
      const running = await t.services.queue.markRunning(leased.id, token, {
        pid: 4242,
        branch: 'vespiary/a',
      });
      assert.equal(running.state, 'running');
      assert.equal(running.pid, 4242);
      assert.equal(running.branch, 'vespiary/a');
      assert.equal(running.startedAt, t.clock.now());
      assert.equal(t.eventsOf('job.started')[0]?.data.title, 'a');
      await assert.rejects(
        t.services.queue.complete(leased.id, 'stale-token', {}),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.queue.heartbeat(leased.id, 'stale-token'),
        { code: 'E_CONFLICT' }
      );
      const done = await t.services.queue.complete(leased.id, token, {
        exitCode: 0,
        resultSummary: 'all good',
      });
      assert.equal(done.state, 'succeeded');
      assert.equal(done.resultSummary, 'all good');
      assert.equal(done.finishedAt, t.clock.now());
      await assert.rejects(t.services.queue.heartbeat(leased.id, token), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(
        t.services.queue.fail(leased.id, token, { error: 'late' }),
        { code: 'E_CONFLICT' }
      );
      assert.deepEqual(
        t.recorded
          .filter(event => event.subjectId === leased.id)
          .map(event => event.type),
        ['job.queued', 'job.leased', 'job.started', 'job.succeeded']
      );
    });

    it('extends several leases with one write, each with an answer of its own', async () => {
      const { queue } = t.services;
      const leases = [];
      for (const title of ['one', 'two', 'done', 'cancelled', 'taken']) {
        await enqueue(title);
        const job = await queue.lease({ nodeId: 'n1' });
        assert.ok(job);
        leases.push({ id: job.id, token: job.leaseToken });
      }
      const [one, two, done, cancelled, taken] = leases.map(
        ({ id, token }) => ({
          id,
          token: String(token),
        })
      );
      assert.ok(one && two && done && cancelled && taken);
      await queue.complete(done.id, done.token, {});
      await queue.cancel(cancelled.id, by);
      t.clock.advance(30_000);
      const run = mock.method(t.store, 'run');
      const all = mock.method(t.store, 'all');

      const answers = await Promise.allSettled(
        queue.heartbeats([
          done,
          one,
          // What this node still holds of an attempt that a newer one replaced.
          { id: one.id, token: 'an-older-lease' },
          cancelled,
          two,
          { id: taken.id, token: two.token },
        ])
      );

      const writes = [...run.mock.calls, ...all.mock.calls]
        .map(call => String(call.arguments[0]))
        .filter(sql => !sql.startsWith('SELECT'));
      assert.equal(writes.length, 1);
      const leaseExpiresAt = t.clock.now() + 60_000;
      const extended = { leaseExpiresAt, leaseTtlMs: 60_000 };
      assert.deepEqual(
        answers.map(answer =>
          answer.status === 'fulfilled' ? answer.value : answer.reason.code
        ),
        [
          'E_CONFLICT',
          extended,
          'E_CONFLICT',
          'E_CONFLICT',
          extended,
          'E_CONFLICT',
        ]
      );
      const expiries = [];
      for (const { id } of [one, two, taken]) {
        const job = await t.services.jobs.get(id);
        expiries.push(job.leaseExpiresAt);
      }
      assert.deepEqual(expiries, [
        leaseExpiresAt,
        leaseExpiresAt,
        leaseExpiresAt - 30_000,
      ]);
    });

    it('does not hold up the other leases for a job that is being changed', async test => {
      if (t.store.driver !== 'postgres') {
        test.skip('SQLite runs one transaction at a time');
        return;
      }
      const { queue } = t.services;
      const leases = [];
      for (const title of ['busy', 'free', 'lost']) {
        await enqueue(title);
        const job = await queue.lease({ nodeId: 'n1' });
        assert.ok(job);
        leases.push({ id: job.id, token: String(job.leaseToken) });
      }
      const [busy, , lost] = leases;
      assert.ok(busy && lost);
      await queue.cancel(lost.id, by);
      /** @type {PromiseWithResolvers<void>} */
      const locked = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const release = Promise.withResolvers();
      const change = t.store.tx(async () => {
        await t.store.get('SELECT id FROM jobs WHERE id = ? FOR UPDATE', [
          busy.id,
        ]);
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      let answered = false;
      const [held, free, gone] = queue.heartbeats(leases);

      try {
        const note = async () => {
          await held;
          answered = true;
        };
        void note();
        await assert.rejects(gone ?? Promise.resolve(), { code: 'E_CONFLICT' });
        await free;
        assert.equal(answered, false);
      } finally {
        release.resolve();
        await change;
      }
      await held;
    });

    it('extends leases with one write while somebody comments on their jobs', async test => {
      if (t.store.driver !== 'postgres') {
        test.skip('SQLite runs one transaction at a time');
        return;
      }
      const { queue } = t.services;
      /** @type {{ id: string, token: string }[]} */
      const leases = [];
      for (const title of ['one', 'two']) {
        await enqueue(title);
        const job = await queue.lease({ nodeId: 'n1' });
        assert.ok(job);
        leases.push({ id: job.id, token: String(job.leaseToken) });
      }
      /** @type {PromiseWithResolvers<void>} */
      const commented = Promise.withResolvers();
      /** @type {PromiseWithResolvers<void>} */
      const release = Promise.withResolvers();
      const comments = t.store.tx(async () => {
        for (const { id } of leases) {
          await t.store.run(
            'INSERT INTO job_comments (id, job_id, author, text, created_at) VALUES (?, ?, ?, ?, ?)',
            [`c_${id}`, id, 'cli', 'Hm', 1]
          );
        }
        commented.resolve();
        await release.promise;
      });
      await commented.promise;
      const run = mock.method(t.store, 'run');
      const all = mock.method(t.store, 'all');

      try {
        await Promise.all(queue.heartbeats(leases));
      } finally {
        release.resolve();
        await comments;
      }

      const writes = [...run.mock.calls, ...all.mock.calls]
        .map(call => String(call.arguments[0]))
        .filter(sql => sql.startsWith('UPDATE'));
      assert.equal(writes.length, 1);
    });

    it("keeps a succeeded job's result in the store for nodes that did not run it", async () => {
      await enqueue('remote');
      const leased = await t.services.queue.lease({ nodeId: 'n_elsewhere' });
      const missing = await t.services.jobs.readResult(String(leased?.id));
      assert.equal(missing, null);
      const report = `# Review\n${'details '.repeat(5_000)}\nVerdict: reject`;
      await t.services.queue.complete(
        String(leased?.id),
        String(leased?.leaseToken),
        {
          resultSummary: report.slice(0, 500),
          resultText: report,
        }
      );
      const stored = await t.services.jobs.readResult(String(leased?.id));
      assert.equal(stored, report);
      const job = await t.services.jobs.get(String(leased?.id));
      assert.equal(job.resultSummary, report.slice(0, 500));
      const preview = await t.services.jobs.reportPreview(job);
      assert.equal(preview, report.slice(0, 501));
    });

    it('keeps a report that fits exactly and ignores whitespace after it', async () => {
      await enqueue('exact');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased?.leaseToken);
      const resultSummary = `${'All checks passed. '.repeat(26)}Passed`;
      assert.equal(resultSummary.length, 500);
      const job = await t.services.queue.complete(
        leased.id,
        leased.leaseToken,
        {
          resultSummary,
          resultText: `\n${resultSummary}\t\n`,
        }
      );
      const preview = await t.services.jobs.reportPreview(job);
      assert.equal(preview, resultSummary);
    });

    it('skips unavailable accounts and preserves pins, capacity and model tags', async () => {
      const { settings, accounts, queue } = t.services;
      await assert.rejects(
        settings.update('swarm', { fallbacks: ['unknown:x'] })
      );
      await settings.update('swarm', {
        fallbacks: ['codex', 'grok', 'ollama:qwen3:8b'],
      });
      const account = await reviewedAccount(t.services, {
        provider: 'codex',
        label: 'primary',
        authKind: 'cli_login',
      });
      await accounts.setCooldown(account.id, {
        until: t.clock.now() + 3600000,
        error: 'weekly usage limit',
      });
      await enqueue('pinned', { accountId: account.id });
      const job = await enqueue('free');
      const holds = await queue.holds([]);
      assert.deepEqual(holds, {
        total: 1,
        reasons: { 'usage limit': 1 },
        until: t.clock.now() + 3600000,
      });
      const request = { nodeId: 'n1', signedOut: ['grok'] };
      const held = await queue.lease({
        ...request,
        providerLimits: { ollama: 0 },
      });
      assert.equal(held, null);
      const leased = await queue.lease(request);
      assert.equal(leased?.id, job.id);
      assert.equal(leased?.provider, 'ollama');
      assert.equal(leased?.model, 'qwen3:8b');
      assert.match(JSON.stringify(leased?.metadata), /weekly limit/);
    });

    it('settles jobs whose agent output carries NUL characters', async () => {
      await enqueue('nul-fail');
      await enqueue('nul-done');
      const failing = await t.services.queue.lease({ nodeId: 'n1' });
      const failed = await t.services.queue.fail(
        String(failing?.id),
        String(failing?.leaseToken),
        {
          error: 'crash\u0000junk',
          retryable: false,
        }
      );
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error?.replaceAll('\u0000', ''), 'crashjunk');
      const passing = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.jobs.progress(String(passing?.id), 'half\u0000way', {
        by: 'agent',
      });
      const done = await t.services.queue.complete(
        String(passing?.id),
        String(passing?.leaseToken),
        {
          resultSummary: 'done\u0000',
          metadata: { subjectBody: 'a\u0000b' },
        }
      );
      assert.equal(done.state, 'succeeded');
      assert.equal(done.resultSummary?.replaceAll('\u0000', ''), 'done');
      assert.equal(done.metadata.subjectBody, 'ab');
    });

    it('reclaims expired leases after a simulated node crash, without double ownership', async () => {
      const job = await enqueue('a', { maxAttempts: 2 });
      const crashed = await t.services.queue.lease({ nodeId: 'n-crashed' });
      assert.ok(crashed);
      await t.services.queue.markRunning(job.id, crashed.leaseToken, {
        pid: 1,
      });
      t.clock.advance(59_000);
      const early = await t.services.queue.reclaimExpired();
      assert.deepEqual(early, { requeued: [], parked: [] });
      t.clock.advance(2_000);
      const reclaimed = await t.services.queue.reclaimExpired();
      assert.deepEqual(reclaimed, { requeued: [job.id], parked: [] });
      const again = await t.services.queue.reclaimExpired();
      assert.deepEqual(again, { requeued: [], parked: [] });
      const requeued = await t.services.jobs.get(job.id);
      assert.equal(requeued.state, 'queued');
      assert.equal(requeued.attempts, 0);
      assert.equal(requeued.leaseNode, null);
      assert.equal(requeued.pid, null);
      assert.equal(requeued.error, 'A node lost its connection');

      t.clock.advance(30_000);
      const takeover = await t.services.queue.lease({ nodeId: 'n-healthy' });
      assert.equal(takeover?.id, job.id);
      // The crashed node comes back and tries to report: every write is
      // refused.
      await assert.rejects(
        t.services.queue.heartbeat(job.id, crashed.leaseToken),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.queue.complete(job.id, crashed.leaseToken, {}),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(
        t.services.queue.markRunning(job.id, crashed.leaseToken, {}),
        { code: 'E_CONFLICT' }
      );
      const owned = await t.services.jobs.get(job.id);
      assert.equal(owned.leaseNode, 'n-healthy');

      t.clock.advance(61_000);
      const second = await t.services.queue.reclaimExpired();
      assert.deepEqual(second, { requeued: [job.id], parked: [] });
      assert.equal(t.eventsOf('job.requeued').length, 2);
    });

    it('lists leased jobs with tokens for reattach on the owning node only', async () => {
      await enqueue('a');
      await enqueue('b');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.lease({ nodeId: 'n2' });
      const mine = await t.services.queue.leasedBy('n1');
      assert.deepEqual(
        mine.map(job => [job.id, job.leaseToken]),
        [[leased?.id, leased?.leaseToken]]
      );
    });

    it('cancels running jobs and tells the owning node through the event', async () => {
      await enqueue('a');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      await t.services.queue.markRunning(leased.id, leased.leaseToken, {
        pid: 99,
      });
      const cancelled = await t.services.queue.cancel(leased.id, {
        by: 'admin',
        reason: 'not needed',
      });
      assert.equal(cancelled.state, 'cancelled');
      assert.equal(cancelled.error, 'not needed');
      const [event] = t.eventsOf('job.cancelled');
      assert.deepEqual(
        {
          nodeId: event?.data.nodeId,
          previousState: event?.data.previousState,
          pid: event?.data.pid,
        },
        { nodeId: 'n1', previousState: 'running', pid: 99 }
      );
      await assert.rejects(
        t.services.queue.complete(leased.id, leased.leaseToken, {}),
        { code: 'E_CONFLICT' }
      );
      await assert.rejects(t.services.queue.cancel(leased.id, by), {
        code: 'E_CONFLICT',
      });
    });
  },
  (services, testProject) => {
    t = services;
    project = testProject;
  }
);
