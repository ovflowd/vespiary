import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { Project } from '../types.d.ts' */

const by = { by: 'tester' };

for (const driver of DRIVERS) {
  describe(`queue (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {Project} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({
        driver,
        queue: { leaseTtlMs: 60_000, backoffMs: () => 30_000 },
      });
      project = await createProject(t.services);
      for (const id of ['codex', 'grok', 'claude', 'ollama']) {
        await t.services.accounts.verifyRun(id, null, true);
      }
    });
    afterEach(() => t.cleanup());

    /**
     * @param {string} title
     * @param {Record<string, unknown>} [extra]
     */
    const enqueue = (title, extra = {}) =>
      t.services.queue.enqueue(
        { project: project.name, title, prompt: `do ${title}`, ...extra },
        by
      );

    /** @param {string[]} expected titles of queued jobs in scheduling order */
    const expectOrder = async expected => {
      const jobs = await t.services.queue.list({ state: 'queued' });
      assert.deepEqual(
        jobs.map(job => job.title),
        expected
      );
    };

    it('enqueues with defaults from settings and the project', async () => {
      await t.services.settings.update('swarm', {
        provider: 'opencode',
        model: 'x/y',
        maxAttempts: 4,
        defaultMode: 'ro',
      });
      await t.services.projects.update(project.id, { defaultBranch: 'main' });
      const job = await enqueue('first');
      assert.match(job.id, /^j_/);
      assert.equal(job.state, 'queued');
      assert.equal(job.provider, 'opencode');
      assert.equal(job.model, 'x/y');
      assert.equal(job.maxAttempts, 4);
      assert.equal(job.mode, 'ro');
      assert.equal(job.baseRef, 'main');
      assert.equal(job.createdBy, 'tester');
      assert.equal(job.attempts, 0);
      assert.equal(/** @type {any} */ (job).leaseToken, undefined);
      const [queued] = t.eventsOf('job.queued');
      assert.equal(queued?.subjectId, job.id);
      assert.equal(queued?.data.title, 'first');
    });

    it('pins a branchless parent and keeps an explicit parent over a destination owner', async () => {
      const commit = 'a'.repeat(40);
      const parent = await enqueue('parent', { metadata: { commit } });
      const review = await enqueue('review', {
        kind: 'review',
        parentId: parent.id,
        baseRef: 'main',
      });
      assert.equal(review.baseRef, commit);
      assert.equal(review.metadata.reviewCommit, commit);
      assert.equal(review.mode, 'ro');
      await enqueue('owner', { branch: 'other' });
      const fix = await enqueue('fix', {
        parentId: parent.id,
        branch: 'other',
      });
      assert.equal(fix.metadata.fixOf, parent.id);
      assert.equal(fix.metadata.fixCommit, commit);
      assert.equal(fix.branch, 'other');
    });

    it('rejects writable parent reviews and explicit review destinations', async () => {
      const parent = await enqueue('parent');
      const review = { kind: 'review', parentId: parent.id };
      const branch = 'review-output';
      for (const options of [
        { mode: 'rw', branch },
        { mode: 'rw' },
        { branch },
      ]) {
        await assert.rejects(
          enqueue('review', { ...review, ...options }),
          /read-only.*output branch/
        );
      }
      await expectOrder(['parent']);
    });

    it('links branch continuations and review blockers to the reviewed job', async () => {
      const work = await enqueue('work', {
        metadata: { commit: 'b'.repeat(40) },
        branch: 'feature',
        baseRef: 'main',
      });
      const review = await enqueue('review', {
        kind: 'review',
        mode: 'ro',
        parentId: work.id,
      });
      assert.equal(review.baseRef, work.metadata.commit);
      for (const options of [
        { branch: 'feature' },
        { parentId: review.id },
        { baseRef: 'feature' },
      ]) {
        const fix = await enqueue('fix', options);
        assert.equal(fix.parentId, work.id);
        assert.equal(fix.metadata.fixOf, work.id);
        assert.equal(fix.metadata.fixBranch, 'feature');
        assert.equal(fix.branch, null);
        assert.equal(fix.baseRef, 'main');
      }
    });

    it('does not enroll free-text approvals or retain forged check evidence', async () => {
      const parent = await enqueue('parent');
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(first);
      await t.services.queue.complete(parent.id, first.leaseToken, {});
      const review = await enqueue('review', {
        kind: 'review',
        parentId: parent.id,
        metadata: { mergeReport: ['ok'] },
      });
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(lease);
      const done = await t.services.queue.complete(
        review.id,
        lease.leaseToken,
        {
          resultSummary: 'APPROVED',
          resultText: 'APPROVED',
          metadata: {
            mergeReport: ['ok'],
            reviewBlocked: false,
            mergeSource: 'fake',
          },
        }
      );
      const enrolled = await t.services.kv.keys('merge.reviews');
      assert.deepEqual(enrolled, []);
      assert.equal(done.metadata.mergeReport, undefined);
      assert.equal(done.metadata.reviewBlocked, undefined);
      assert.equal(done.metadata.mergeSource, undefined);
    });

    it('never leases an integration job left by a disabled queue', async () => {
      await t.services.queue.enqueue(
        { project: project.name, title: 'integration', prompt: 'work' },
        { by: 'merge-queue' }
      );
      const normal = await enqueue('ordinary');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.id, normal.id);
    });

    it('rejects protected job branches independently of baseRef', async () => {
      await t.services.projects.update(project.id, {
        defaultBranch: 'trunk',
        providerOverrides: { protectedBranches: ['prod', 'stable/*'] },
      });
      for (const branch of [
        'main',
        'MASTER',
        'release/v1',
        'trunk',
        'refs/heads/trunk',
        'prod',
        'stable/v2',
      ]) {
        await assert.rejects(
          enqueue('x', { branch, baseRef: 'topic' }),
          /protected/
        );
      }
    });

    it('validates input and the project', async () => {
      await assert.rejects(enqueue(''), { code: 'E_INVALID' });
      await assert.rejects(
        t.services.queue.enqueue(
          { project: 'missing', title: 'x', prompt: 'y' },
          by
        ),
        {
          code: 'E_NOT_FOUND',
        }
      );
      await assert.rejects(enqueue('x', { parentId: 'j_nope' }), {
        code: 'E_INVALID',
      });
      await assert.rejects(enqueue('x', { branch: '-rf' }), {
        code: 'E_INVALID',
      });
    });

    it('orders by priority, then rank, then creation', async () => {
      await enqueue('a');
      await enqueue('b');
      await enqueue('urgent', { priority: 5 });
      await enqueue('c');
      await enqueue('low', { priority: -1 });
      await expectOrder(['urgent', 'a', 'b', 'c', 'low']);
      const listed = await t.services.queue.list({ state: 'queued' });
      assert.deepEqual(
        listed.map(job => job.position),
        [1, 2, 3, 4, 5]
      );
    });

    it('lists held jobs first, then queued ones in run order, then parked ones', async () => {
      const leased = await enqueue('leased', { priority: -5 });
      await t.services.queue.lease({ nodeId: 'n1' });
      const held = await enqueue('held', { priority: 50 });
      await t.services.queue.park(held.id, by);
      await enqueue('normal');
      await enqueue('urgent', { priority: 10 });
      const listed = await t.services.queue.list();
      assert.deepEqual(
        listed.map(job => [job.title, job.state, job.position]),
        [
          ['leased', 'leased', undefined],
          ['urgent', 'queued', 1],
          ['normal', 'queued', 2],
          ['held', 'parked', undefined],
        ]
      );
      assert.equal(listed[0]?.id, leased.id);
    });

    it('searches the queue and keeps the positions of the whole queue', async () => {
      for (const title of ['lint', 'Build docs', 'test', 'build site']) {
        await enqueue(title);
      }

      const found = await t.services.queue.list({ q: 'BUILD' });
      assert.deepEqual(
        found.map(job => [job.title, job.position]),
        [
          ['Build docs', 2],
          ['build site', 4],
        ]
      );
    });

    it('moves jobs up, down, to the top and to the bottom', async () => {
      const a = await enqueue('a');
      const b = await enqueue('b');
      const c = await enqueue('c');
      await t.services.queue.move(c.id, 'up', by);
      await expectOrder(['a', 'c', 'b']);
      await t.services.queue.move(c.id, 'top', by);
      await expectOrder(['c', 'a', 'b']);
      await t.services.queue.move(c.id, 'bottom', by);
      await expectOrder(['a', 'b', 'c']);
      await t.services.queue.move(a.id, 'down', by);
      await expectOrder(['b', 'a', 'c']);
      await t.services.queue.move(b.id, 'up', by);
      await expectOrder(['b', 'a', 'c']);
      const moved = t.eventsOf('job.moved');
      assert.equal(moved.length, 4);
      assert.equal(moved[0]?.data.to, 'up');
    });

    it('takes the neighbour priority when a move crosses a priority boundary', async () => {
      await enqueue('high', { priority: 10 });
      const normal = await enqueue('normal');
      const low = await enqueue('low', { priority: -5 });
      const up = await t.services.queue.move(normal.id, 'up', by);
      assert.equal(up.priority, 10);
      await expectOrder(['normal', 'high', 'low']);
      const down = await t.services.queue.move(normal.id, 'bottom', by);
      assert.equal(down.priority, -5);
      await expectOrder(['high', 'low', 'normal']);
      await t.services.queue.move(low.id, 'down', by);
      await expectOrder(['high', 'normal', 'low']);
    });

    it('renumbers ranks when the gap between neighbours runs out', async () => {
      const jobs = [];
      for (const title of ['a', 'b', 'c']) {
        const job = await enqueue(title);
        jobs.push(job);
      }
      const last = /** @type {(typeof jobs)[number]} */ (jobs.at(-1));
      // Repeatedly squeezing the last job between the first two halves the gap
      // each time.
      for (let i = 0; i < 60; i++) {
        await t.services.queue.move(last.id, 'top', by);
        await t.services.queue.move(last.id, 'down', by);
      }
      await expectOrder(['a', 'c', 'b']);
      const listed = await t.services.queue.list({ state: 'queued' });
      const ranks = listed.map(job => job.rank);
      assert.ok(
        ranks[1] - ranks[0] > 1e-6 && ranks[2] - ranks[1] > 1e-6,
        String(ranks)
      );
    });

    it('refuses to move or re-prioritise jobs that are not queued', async () => {
      const job = await enqueue('a');
      await t.services.queue.cancel(job.id, by);
      await assert.rejects(t.services.queue.move(job.id, 'up', by), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(t.services.queue.setPriority(job.id, 3, by), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(
        t.services.queue.move(job.id, /** @type {any} */ ('sideways'), by),
        { code: 'E_INVALID' }
      );
    });

    it('sets priority and places the job at the end of its new priority', async () => {
      await enqueue('x', { priority: 3 });
      const a = await enqueue('a');
      await enqueue('b');
      const updated = await t.services.queue.setPriority(a.id, 3, by);
      assert.equal(updated.priority, 3);
      await expectOrder(['x', 'a', 'b']);
      await assert.rejects(t.services.queue.setPriority(a.id, 5000, by), {
        code: 'E_INVALID',
      });
    });

    it('seeks past the saved queue position after reprioritization and removal', async () => {
      const first = await enqueue('first', { priority: 5 });
      const second = await enqueue('second');
      const queue = t.services.queue;
      const head = await queue.page({ limit: 1 });
      assert.ok(head.next);
      const forged = Buffer.from(head.next, 'base64url');
      forged.writeUInt8(forged.readUInt8() ^ 1);
      await assert.rejects(
        queue.page({ after: forged.toString('base64url') }),
        { code: 'E_INVALID' }
      );
      const query = { after: head.next, limit: 1 };
      await queue.setPriority(first.id, -1, by);
      const moved = await queue.page(query);
      assert.equal(moved.jobs[0]?.id, second.id);
      await queue.cancel(first.id, by);
      const removed = await queue.page(query);
      assert.equal(removed.jobs[0]?.id, second.id);
      assert.equal(removed.next, null);
      await assert.rejects(queue.page({ after: 'bad!' }), {
        code: 'E_INVALID',
      });
    });

    it('clears queued jobs, optionally of one project only', async () => {
      const other = await createProject(t.services, 'other');
      await enqueue('a');
      await enqueue('b');
      const keep = await t.services.queue.enqueue(
        { project: other.id, title: 'c', prompt: 'p' },
        by
      );
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      const result = await t.services.queue.clear(
        { project: project.name },
        by
      );
      assert.equal(result.cancelled, 1);
      await expectOrder(['c']);
      const stillLeased = await t.services.jobs.get(leased.id);
      assert.equal(stillLeased.state, 'leased');
      const [cleared] = t.eventsOf('queue.cleared');
      assert.equal(cleared?.data.count, 1);
      const all = await t.services.queue.clear({}, by);
      assert.deepEqual(all.ids, [keep.id]);
    });

    it('parks (holds), resumes in place and retries at the end', async () => {
      const a = await enqueue('a');
      await enqueue('b');
      await enqueue('c');
      const held = await t.services.queue.park(a.id, by);
      assert.equal(held.state, 'parked');
      assert.equal(held.metadata.parkReason, 'held');
      assert.equal(t.eventsOf('job.parked')[0]?.data.title, 'a');
      await expectOrder(['b', 'c']);
      const resumed = await t.services.queue.resume(a.id, by);
      assert.equal(resumed.state, 'queued');
      assert.equal(resumed.metadata.parkReason, undefined);
      await expectOrder(['a', 'b', 'c']);
      await t.services.queue.cancel(a.id, by);
      const retried = await t.services.queue.retry(a.id, by);
      assert.equal(retried.state, 'queued');
      await expectOrder(['b', 'c', 'a']);
      await assert.rejects(
        t.services.queue
          .park(a.id, by)
          .then(() => t.services.queue.park(a.id, by)),
        {
          code: 'E_CONFLICT',
        }
      );
      const fresh = await enqueue('d');
      await assert.rejects(t.services.queue.retry(fresh.id, by), {
        code: 'E_CONFLICT',
      });
    });

    it('skips a provider at its per-node limit and leases the next job', async () => {
      await enqueue('local one', { provider: 'ollama', priority: 9 });
      await enqueue('local two', { provider: 'ollama', priority: 8 });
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
      await enqueue('mlx job', { provider: 'mlx', priority: 9 });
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

    it('leases a Mac local-model jobs only, whatever limits it sends', async () => {
      await enqueue('claude job', { provider: 'claude', priority: 9 });
      await enqueue('ollama job', { provider: 'ollama' });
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

    it('reruns a finished job as a new job with the same options', async () => {
      const original = await enqueue('again', {
        priority: 7,
        mode: 'ro',
        labels: ['gpu'],
        branch: 'feature/x',
        metadata: { origin: 'chat' },
      });
      await assert.rejects(t.services.queue.rerun(original.id, by), {
        code: 'E_CONFLICT',
      });
      const leased = await t.services.queue.lease({
        nodeId: 'n1',
        labels: ['gpu'],
      });
      await t.services.queue.complete(original.id, String(leased?.leaseToken), {
        resultSummary: 'done',
      });
      const copy = await t.services.queue.rerun(original.id, { by: 'human' });
      assert.notEqual(copy.id, original.id);
      assert.equal(copy.state, 'queued');
      assert.equal(copy.createdBy, 'human');
      assert.deepEqual(copy.metadata, { rerunOf: original.id });
      for (const key of /** @type {const} */ ([
        'projectId',
        'title',
        'prompt',
        'kind',
        'provider',
        'model',
        'mode',
        'baseRef',
        'branch',
        'labels',
        'priority',
        'maxAttempts',
      ])) {
        assert.deepEqual(copy[key], original[key], key);
      }
      const kept = await t.services.jobs.get(original.id);
      assert.equal(kept.state, 'succeeded');
      assert.equal(kept.resultSummary, 'done');
      assert.equal(t.eventsOf('job.queued').at(-1)?.data.jobId, copy.id);
      await assert.rejects(t.services.queue.rerun('j_missing', by), {
        code: 'E_NOT_FOUND',
      });
    });

    it('reruns without the branch the executor named or a deleted parent', async () => {
      const parent = await enqueue('parent');
      const child = await enqueue('child', {
        mode: 'rw',
        kind: 'agent',
        parentId: parent.id,
      });
      await t.services.queue.cancel(parent.id, by);
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.id, child.id);
      const token = String(leased?.leaseToken);
      await t.services.queue.markRunning(child.id, token, {
        branch: `vespiary/${child.id}`,
      });
      await t.services.queue.complete(child.id, token, {});
      await t.services.jobs.remove({ ids: [parent.id] }, by);

      const copy = await t.services.queue.rerun(child.id, by);
      assert.equal(copy.branch, null);
      assert.equal(copy.parentId, null);
      assert.equal(copy.mode, 'rw');
      assert.equal(copy.kind, 'agent');

      const fallback = await enqueue('fallback', { mode: 'rw' });
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, copy.id);
      await t.services.queue.cancel(copy.id, by);
      const third = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(third?.id, fallback.id);
      const thirdToken = String(third?.leaseToken);
      await t.services.queue.markRunning(fallback.id, thirdToken, {
        branch: `vespiary-${fallback.id}`,
      });
      await t.services.queue.complete(fallback.id, thirdToken, {});
      const again = await t.services.queue.rerun(fallback.id, by);
      assert.equal(again.branch, null);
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
    });

    it('requeues retryable failures with backoff and parks them when attempts run out', async () => {
      const job = await enqueue('flaky', { maxAttempts: 2 });
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, job.id);
      const requeued = await t.services.queue.fail(
        job.id,
        String(first?.leaseToken),
        { error: 'boom', exitCode: 1 }
      );
      assert.equal(requeued.state, 'queued');
      assert.equal(requeued.attempts, 1);
      assert.equal(requeued.rank, job.rank);
      assert.equal(requeued.availableAt, t.clock.now() + 30_000);
      const tooEarly = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(tooEarly, null);
      t.clock.advance(30_000);
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, job.id);
      const parked = await t.services.queue.fail(
        job.id,
        String(second?.leaseToken),
        { error: 'boom again' }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 2);
      assert.equal(parked.metadata.parkReason, 'attempts');
      assert.equal(parked.error, 'boom again');
      const [parkedEvent] = t.eventsOf('job.parked');
      assert.equal(parkedEvent?.data.reason, 'attempts');
      assert.equal(parkedEvent?.data.title, 'flaky');
      assert.equal(t.eventsOf('job.requeued')[0]?.data.title, 'flaky');
      const resumed = await t.services.queue.resume(job.id, by);
      assert.equal(resumed.attempts, 0);
      assert.equal(resumed.availableAt, null);
    });

    it('requeues a usage-limited failure without using up an attempt across repeated outages', async () => {
      const job = await enqueue('limited', { maxAttempts: 1 });
      for (let round = 0; round < 20; round += 1) {
        const leased = await t.services.queue.lease({ nodeId: 'n1' });
        assert.equal(leased?.id, job.id);
        const requeued = await t.services.queue.fail(
          job.id,
          String(leased?.leaseToken),
          {
            error: "You've hit your weekly limit",
            usageLimited: { availableAt: t.clock.now() },
          }
        );
        assert.equal(requeued.state, 'queued');
        assert.equal(requeued.attempts, 0);
        assert.ok(
          requeued.availableAt && requeued.availableAt >= t.clock.now() + 1000
        );
        t.clock.advance(requeued.availableAt - t.clock.now());
      }

      assert.equal(t.eventsOf('job.requeued')[0]?.data.reason, 'usage_limit');

      const last = await t.services.queue.lease({ nodeId: 'n1' });
      const parked = await t.services.queue.fail(
        job.id,
        String(last?.leaseToken),
        {
          error: "You've hit your weekly limit",
          usageLimited: { availableAt: t.clock.now() },
        }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 0);
    });

    it('waits and alerts on malformed JSON and invalid policy scopes', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('policy');
      for (const value of [
        '{',
        '{"allowedProviders":"bad"}',
        '{"projectPolicies":{"p":{"allowedProviders":true}}}',
        '{"jobPolicies":{"j":{"allowedProviders":[1]}}}',
      ]) {
        await t.store.run("UPDATE settings SET value=? WHERE key='swarm'", [
          value,
        ]);
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease, null);
        const waiting = await t.services.jobs.get(job.id);
        assert.equal(
          waiting.metadata.waitingForCapacity.reason,
          'invalid provider policy'
        );
      }
      assert.equal(t.eventsOf('alert').length, 1);
    });
    for (const provider of ['grok', 'claude']) {
      it(`keeps Grok verification deadlines for ${provider} jobs when a disabled node polls between attempts`, async () => {
        if (provider === 'claude') {
          await t.services.settings.update('swarm', {
            allowedProviders: ['grok'],
            fallbacks: ['grok'],
          });
        }
        const { queue, jobs } = t.services;
        const job = await enqueue('waiting', { provider });
        const since = t.clock.now();
        const due = new Set();
        for (let minute = 0; minute < 180; minute++) {
          const disabled = minute % 2 === 1;
          await queue.lease({
            nodeId: disabled ? 'n2' : 'n1',
            unavailable: { grok: disabled ? 'is disabled' : 'is unverified' },
            verificationDue: id => {
              assert.equal(disabled, false);
              assert.equal(id, 'grok');
              due.add(Math.floor(minute / 15));
            },
          });
          if (minute < 120) {
            const waiting = await jobs.get(job.id);
            assert.equal(waiting.metadata.waitingForCapacity.since, since);
            assert.equal(
              waiting.metadata.waitingForCapacity.until,
              since + (Math.floor((minute - (minute % 2)) / 15) + 1) * 900000
            );
            assert.equal(waiting.state, 'queued');
          }
          if (minute === 120) {
            const parked = await jobs.get(job.id);
            assert.equal(parked.state, 'parked');
          }
          t.clock.advance(60000);
        }
        assert.deepEqual([...due], [1, 2, 3, 4, 5, 6, 7]);
      });
    }

    for (const reason of [
      'has no enabled accounts',
      'has no account outside cooldown or usage limits',
    ]) {
      it(`keeps Grok probes due when another satellite ${reason}`, async () => {
        const { queue, jobs } = t.services;
        const job = await enqueue('waiting', { provider: 'grok' });
        /** @type {number[]} */
        const probes = [];
        for (let minute = 0; minute < 180; minute += 5) {
          const unavailable = minute % 10 !== 0;
          await queue.lease({
            nodeId: unavailable ? 'n2' : 'n1',
            noFileProjects: true,
            verifiedProviders: [],
            unavailable: { grok: unavailable ? reason : 'is unverified' },
            verificationDue: id => {
              assert.equal(unavailable, false);
              assert.equal(id, 'grok');
              probes.push(minute);
            },
          });
          t.clock.advance(5 * 60000);
        }
        assert.equal(probes[0], 20);
        const parked = await jobs.get(job.id);
        assert.equal(parked.state, 'parked');
        assert.deepEqual(
          t.eventsOf('alert').map(e => e.data.kind),
          ['provider.unverified']
        );
      });
    }

    it('recognizes verification from a satellite with its only Ollama slot occupied', async () => {
      const { queue, jobs } = t.services;
      const verified = {
        nodeId: 'n1',
        noFileProjects: true,
        verifiedProviders: ['ollama'],
        providerLimits: { ollama: 1 },
      };
      const other = {
        nodeId: 'n2',
        noFileProjects: true,
        verifiedProviders: [],
        unavailable: { ollama: 'is unverified' },
      };
      await enqueue('occupied', { provider: 'ollama' });
      const first = await queue.lease(verified);
      assert.ok(first);
      const job = await enqueue('waiting', { provider: 'ollama' });
      await queue.lease(other);
      t.clock.advance(119 * 60000);
      const full = await queue.lease(verified);
      assert.equal(full, null);
      t.clock.advance(60000);
      await queue.lease(other);
      const waiting = await jobs.get(job.id);
      assert.equal(waiting.state, 'queued');
      assert.equal(t.eventsOf('alert').length, 0);
      await queue.complete(first.id, first.leaseToken, {});
      const leased = await queue.lease(verified);
      assert.equal(leased?.id, job.id);
    });

    for (const primaryDisabled of [true, false]) {
      it(`bounds verification with a disabled ${primaryDisabled ? 'primary' : 'fallback added to the wait'}`, async () => {
        const { queue, settings, jobs } = t.services;
        await settings.update('swarm', { fallbacks: ['grok'] });
        const job = await enqueue('waiting', { provider: 'codex' });
        const deadline = primaryDisabled ? 120 : 150;
        let parkedAt;
        /** @type {string[]} */
        const probes = [];
        for (let minute = 0; minute <= 25 * 60; minute += 15) {
          await queue.lease({
            nodeId: 'n1',
            unavailable: primaryDisabled
              ? { codex: 'is disabled', grok: 'is unverified' }
              : {
                  codex: 'is unverified',
                  grok: minute < 30 ? 'has no enabled accounts' : 'is disabled',
                },
            verificationDue: id => probes.push(id),
          });
          const current = await jobs.get(job.id);
          if (current.state === 'parked') {
            parkedAt ??= minute;
          }
          t.clock.advance(15 * 60000);
        }
        assert.equal(parkedAt, deadline);
        assert.deepEqual(
          probes,
          Array(deadline / 15 - 1).fill(primaryDisabled ? 'grok' : 'codex')
        );
        assert.deepEqual(
          t.eventsOf('alert').map(e => e.data.kind),
          ['provider.unverified']
        );
      });
    }

    it('marks a preserved verification probe as overdue on an unavailable node', async () => {
      const { queue, jobs } = t.services;
      const job = await enqueue('waiting', { provider: 'grok' });
      await queue.lease({
        nodeId: 'n1',
        unavailable: { grok: 'is unverified' },
      });
      t.clock.advance(30 * 60000);
      await queue.lease({
        nodeId: 'n2',
        unavailable: { grok: 'has no enabled accounts' },
      });
      const current = await jobs.get(job.id);
      assert.match(current.metadata.waitingForCapacity.reason, /probe overdue/);
    });

    it('alerts after two hours when a fallback was disabled throughout the wait', async () => {
      const { queue, settings, jobs } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('waiting', { provider: 'claude' });
      const request = {
        nodeId: 'n1',
        unavailable: { claude: 'is unverified', grok: 'is disabled' },
      };
      await queue.lease(request);
      t.clock.advance(120 * 60000);
      await queue.lease(request);
      const parked = await jobs.get(job.id);
      assert.equal(parked.state, 'parked');
      assert.equal(t.eventsOf('alert')[0]?.data.kind, 'provider.unverified');
    });

    it('keeps independent verification clocks when nodes exclude different targets', async () => {
      const { queue, jobs, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('waiting', { provider: 'claude' });
      const since = t.clock.now();
      const due = new Set();
      /** @param {number} minute - Time since enqueue */
      const poll = async minute => {
        const first = minute % 20 === 0;
        await queue.lease({
          nodeId: first ? 'n1' : 'n2',
          unavailable: {
            claude: first ? 'is unverified' : 'is disabled',
            grok: first ? 'is disabled' : 'is unverified',
          },
          verificationDue: id => due.add(id),
        });
        t.clock.advance(10 * 60000);
      };
      for (const minute of [0, 10, 20]) {
        await poll(minute);
      }
      const waiting = await jobs.get(job.id);
      assert.deepEqual(waiting.metadata.waitingForCapacity.targets, {
        claude: { since, until: since + 30 * 60000 },
        grok: { since: since + 10 * 60000, until: since + 25 * 60000 },
      });
      assert.deepEqual([...due], ['claude']);
      for (let minute = 30; minute <= 360; minute += 10) {
        await poll(minute);
        const current = await jobs.get(job.id);
        assert.equal(current.state, minute < 130 ? 'queued' : 'parked');
      }
      const alerts = t.eventsOf('alert');
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].data.kind, 'provider.unverified');
      assert.match(String(alerts[0].data.text), /claude, grok/);
    });

    it('clears a recovered target deadline even while its slots are full', async () => {
      const { queue, jobs, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('waiting', { provider: 'claude' });
      await queue.lease({
        nodeId: 'n1',
        unavailable: { claude: 'is unverified', grok: 'is unverified' },
      });
      t.clock.advance(120 * 60000);
      const full = {
        nodeId: 'n2',
        unavailable: { claude: 'is unverified' },
        providerLimits: { grok: 0 },
      };
      await queue.lease(full);
      const waiting = await jobs.get(job.id);
      assert.equal(waiting.state, 'queued');
      assert.equal(waiting.metadata.waitingForCapacity.targets.grok, undefined);
      await queue.lease({
        nodeId: 'n1',
        unavailable: { claude: 'is unverified', grok: 'is disabled' },
      });
      const leased = await queue.lease({
        ...full,
        providerLimits: { grok: 1 },
      });
      assert.equal(leased?.id, job.id);
      assert.equal(leased?.provider, 'grok');
      assert.equal(t.eventsOf('alert').length, 0);
    });

    it('checks original Grok jobs at every lease and bounds the wait', async () => {
      const { queue, accounts, jobs } = t.services;
      await accounts.verifyRun('grok', null, false);
      const job = await enqueue('original', { provider: 'grok' });
      const due = new Set();
      const request = {
        nodeId: 'n1',
        verificationDue: (/** @type {string} */ id) => due.add(id),
      };
      const blocked = await queue.lease(request);
      assert.equal(blocked, null);
      const waiting = await jobs.get(job.id);
      assert.match(
        waiting.metadata.waitingForCapacity.reason,
        /waiting for verification of grok \(probing at \d\d:\d\d\)/
      );
      assert.equal(due.size, 0);
      t.clock.advance(15 * 60000);
      await queue.lease(request);
      assert.deepEqual([...due], ['grok']);
      t.clock.advance(105 * 60000);
      await queue.lease(request);
      const parked = await jobs.get(job.id);
      assert.equal(parked.state, 'parked');
      assert.equal(
        t.eventsOf('alert').at(-1)?.data.kind,
        'provider.unverified'
      );
      await enqueue('ready', { provider: 'grok' });
      await accounts.verifyRun('grok', null, true);
      const excluded = await queue.lease({
        ...request,
        unavailable: { grok: 'is unverified' },
      });
      assert.equal(excluded, null);
      const lease = await queue.lease(request);
      assert.equal(lease?.provider, 'grok');
    });

    it('requires a current successful verification even for explicit Grok', async () => {
      const { queue, accounts, settings } = t.services;
      await settings.update('swarm', {
        fallbacks: ['grok'],
        verificationHours: 1,
      });
      const account = await accounts.create({
        provider: 'grok',
        authKind: 'api_key',
        label: 'untested',
        secret: 'synthetic',
      });
      await enqueue('verify');
      const request = { nodeId: 'n1', signedOut: ['codex'] };
      const missing = await queue.lease(request);
      assert.equal(missing, null);
      await accounts.verifyRun('grok', account.id, true);
      t.clock.advance(3600000);
      const stale = await queue.lease(request);
      assert.equal(stale, null);
      await accounts.verifyRun('grok', account.id, true);
      const ready = await queue.lease(request);
      assert.equal(ready?.provider, 'grok');
    });
    it('rejects invalid pins and parks deleted accounts', async () => {
      const { queue, accounts } = t.services;
      await assert.rejects(enqueue('missing', { accountId: 'absent' }));
      const account = await accounts.create({
        provider: 'codex',
        label: 'pin',
        authKind: 'cli_login',
      });
      await assert.rejects(
        enqueue('wrong', { provider: 'claude', accountId: account.id })
      );
      const job = await enqueue('deleted', { accountId: account.id });
      await accounts.remove(account.id);
      const lease = await queue.lease({ nodeId: 'n1' });
      assert.equal(lease, null);
      const parked = await t.services.jobs.get(job.id);
      assert.equal(parked.state, 'parked');
      assert.match(String(parked.error), /was deleted: unpin/);
      assert.equal(t.eventsOf('alert').length, 1);
    });
    it('holds a rejected model on a cooling pin and checks again at pick', async () => {
      const { queue, accounts, settings } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['next'] },
      });
      const account = await accounts.create({
        provider: 'codex',
        label: 'pin',
        authKind: 'cli_login',
      });
      await accounts.create({
        provider: 'codex',
        label: 'free',
        authKind: 'cli_login',
      });
      const job = await enqueue('pinned', {
        model: 'bad',
        accountId: account.id,
      });
      const until = t.clock.now() + 60000;
      await accounts.setCooldown(account.id, { until, error: 'limit' });
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({ attemptedTargets: { '["codex","bad"]': null } }),
        job.id,
      ]);
      const lease = await queue.lease({ nodeId: 'n1' });
      assert.equal(lease, null);
      const waiting = await t.services.jobs.get(job.id);
      assert.equal(waiting.metadata.waitingForCapacity.until, until);
      await assert.rejects(
        accounts.pick('codex', { pinned: account.id }),
        /cooling/
      );
    });
    it('does not abort leasing on finite out-of-range resets', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('invalid time');
      const first = await queue.lease({ nodeId: 'n1' });
      const retry = await queue.fail(job.id, String(first?.leaseToken), {
        error: 'limit',
        usageLimited: { availableAt: Number.MAX_SAFE_INTEGER },
      });
      assert.equal(retry.availableAt, t.clock.now() + 3600000);
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({
          providerCooldowns: { codex: Number.MAX_SAFE_INTEGER },
          usageLimitUntil: retry.availableAt,
        }),
        job.id,
      ]);
      const later = await enqueue('later', { provider: 'claude' });
      const lease = await queue.lease({ nodeId: 'n1', signedOut: ['grok'] });
      assert.equal(lease?.id, later.id);
      const replacement = await queue.lease({ nodeId: 'n1' });
      assert.equal(replacement?.provider, 'grok');
    });
    it('honours a zero provider requeue budget', async () => {
      await t.services.settings.update('swarm', { maxProviderRequeues: 0 });
      const job = await enqueue('quota');
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      const parked = await t.services.queue.fail(
        job.id,
        String(lease?.leaseToken),
        {
          error: 'quota exceeded',
          usageLimited: { availableAt: t.clock.now() },
        }
      );
      assert.equal(parked.state, 'parked');
      assert.match(String(parked.error), /Provider retry limit/);
    });
    it('parks and scrubs authentication errors despite a reported reset', async () => {
      const job = await enqueue('auth');
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      const parked = await t.services.queue.fail(
        job.id,
        String(lease?.leaseToken),
        {
          error: 'invalid API key xai-synthetic123456789',
          usageLimited: { availableAt: t.clock.now() },
        }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 1);
      assert.match(String(parked.error), /Sign in/);
      assert.doesNotMatch(
        JSON.stringify([parked, t.eventsOf('job.parked')]),
        /synthetic/
      );
    });
    it('intersects restrictions and carries effort on an authorized replacement', async () => {
      const job = await enqueue('restricted');
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        projectPolicies: {
          [project.id]: { allowedProviders: ['claude', 'grok'] },
        },
        jobPolicies: {
          [job.id]: {
            allowedProviders: ['codex', 'grok'],
            fallbacks: ['claude', 'grok:next@high'],
          },
        },
      });
      const blocked = await queue.lease({
        nodeId: 'n1',
        unavailable: { grok: 'missing' },
      });
      assert.equal(blocked, null);
      const leased = await queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.provider, 'grok');
      assert.equal(leased?.model, 'next');
      assert.equal(leased?.metadata.fallback.effort, 'high');
    });

    it('reserves scheduling history at enqueue', async () => {
      const job = await enqueue('client', {
        metadata: {
          providerCooldowns: { codex: t.clock.now() + 1000 },
          attemptedTargets: { '["codex",null]': null },
          usageLimitUntil: 1000,
          usageLimitRequeues: 20,
          fallback: { reason: 'fake' },
          custom: 'kept',
        },
      });
      assert.deepEqual(job.metadata, { custom: 'kept' });
    });

    for (const withFallback of [false, true]) {
      it(`leases past malformed history with fallbacks ${withFallback ? 'on' : 'off'}`, async () => {
        const { queue, settings } = t.services;
        if (withFallback) {
          await settings.update('swarm', { fallbacks: ['grok:next'] });
        }
        const first = await enqueue('legacy', { model: 'bad' });
        const healthy = await enqueue('healthy');
        const poison = { toString: null };
        await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
          JSON.stringify({
            providerCooldowns: { codex: poison, grok: [t.clock.now() + 1000] },
            attemptedTargets: {
              '["codex","bad"]': withFallback
                ? poison
                : String(t.clock.now() + 1000),
              '["grok","next"]': poison,
            },
            usageLimitUntil: poison,
            usageLimitRequeues: poison,
          }),
          first.id,
        ]);
        const request = { nodeId: 'n1', unavailable: {} };
        const lease = await queue.lease(request);
        assert.equal(lease?.id, first.id);
        assert.equal(lease?.provider, 'codex');
        const next = await queue.lease(request);
        assert.equal(next?.id, healthy.id);
        const retry = await queue.fail(first.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: { availableAt: t.clock.now() + 60000 },
        });
        assert.equal(retry.metadata.usageLimitRequeues, 1);
        const replacement = await queue.lease(request);
        assert.equal(replacement?.provider, withFallback ? 'grok' : undefined);
      });
    }

    it('recovers after verified Codex and Grok accounts both hit quota', async () => {
      const { queue, accounts, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const targets = [];
      for (const provider of /** @type {const} */ (['codex', 'grok'])) {
        const account = await accounts.create({
          provider,
          label: provider,
          authKind: 'api_key',
          secret: 'synthetic',
        });
        await accounts.verifyRun(provider, account.id, true);
        targets.push(account);
      }
      const job = await enqueue('quota recovery');
      const until = t.clock.now() + 60000;
      for (const account of targets) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.provider, account.provider);
        await accounts.setCooldown(account.id, { until, error: 'usage limit' });
        await queue.fail(job.id, String(lease?.leaseToken), {
          error: 'quota exceeded',
          usageLimited: { availableAt: until },
        });
      }
      const blocked = await queue.lease({ nodeId: 'n1' });
      assert.equal(blocked, null);
      t.clock.advance(60001);
      const resumed = await queue.lease({ nodeId: 'n1' });
      assert.equal(resumed?.provider, 'grok');
      for (const target of targets) {
        const current = await accounts.get(target.id);
        const verified = await accounts.verified(current.provider, current, 24);
        assert.equal(verified, true);
      }
    });

    it('can return from Grok when the original resets before the fallback', async () => {
      const { queue, settings, jobs } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('return');
      const now = t.clock.now();
      for (const ms of [1000, 60000]) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.provider, ms === 1000 ? 'codex' : 'grok');
        await queue.fail(job.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: { availableAt: now + ms },
        });
      }
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
      const pending = await jobs.get(job.id);
      assert.equal(pending.metadata.waitingForCapacity.until, now + 1000);
      t.clock.advance(1000);
      const next = await queue.lease({ nodeId: 'n1' });
      assert.equal(next?.provider, 'codex');
      assert.equal(next?.attempts, 0);
    });

    it('remembers every CLI cooldown until reset', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        fallbacks: ['grok', 'claude', 'ollama:qwen:8b'],
      });
      const job = await enqueue('cycle');
      for (const provider of ['codex', 'grok', 'claude', 'ollama']) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.provider, provider);
        await queue.fail(job.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: {
            availableAt: t.clock.now() + (provider === 'grok' ? 1000 : 60000),
          },
        });
      }
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
      t.clock.advance(1000);
      const reset = await queue.lease({ nodeId: 'n1' });
      assert.equal(reset?.provider, 'grok');
    });

    it('advances past rejected models and stops at exhaustion', async () => {
      const { queue, settings } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['bad', 'other'] },
      });
      await settings.update('swarm', { fallbacks: ['codex:bad', 'grok:last'] });
      const job = await enqueue('reject', { maxAttempts: 5 });
      for (const model of ['bad', 'other', 'last']) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.model, model);
        const result = await queue.fail(job.id, String(lease?.leaseToken), {
          error: `unknown model ${model}`,
        });
        assert.equal(result.state, model === 'last' ? 'failed' : 'queued');
      }
    });

    it('drops only provider delays on a manual switch', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('switch');
      const first = await queue.lease({ nodeId: 'n1' });
      await queue.fail(job.id, String(first?.leaseToken), {
        error: 'weekly limit',
        usageLimited: { availableAt: t.clock.now() + 60000 },
      });
      await queue.setModel(job.id, { provider: 'claude' }, by);
      const next = await queue.lease({ nodeId: 'n1' });
      assert.equal(next?.provider, 'claude');
      assert.equal(next?.metadata.fallback, undefined);
      await queue.fail(job.id, String(next?.leaseToken), {
        error: 'temporary',
      });
      await queue.setModel(job.id, { provider: 'grok' }, by);
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
    });

    it('uses satellite account eligibility with primary policy', async () => {
      const { queue, settings, accounts } = t.services;
      await settings.update('swarm', { fallbacks: ['claude', 'grok'] });
      const account = await accounts.create({
        provider: 'claude',
        label: 'primary',
        authKind: 'cli_login',
      });
      await accounts.setCooldown(account.id, {
        until: t.clock.now() + 60000,
        error: 'weekly',
      });
      await settings.update('providers', { claude: { enabled: false } });
      await enqueue('satellite');
      const unknown = await queue.lease({
        nodeId: 'n1',
        noFileProjects: true,
        unavailable: { codex: 'has no enabled accounts' },
      });
      assert.equal(unknown, null);
      const lease = await queue.lease({
        nodeId: 'n1',
        noFileProjects: true,
        verifiedProviders: ['claude'],
        unavailable: { codex: 'has no enabled accounts' },
      });
      assert.equal(lease?.provider, 'claude');
    });

    it('skips missing first and fallback CLIs despite unknown auth', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok', 'claude'] });
      await enqueue('missing');
      const lease = await queue.lease({
        nodeId: 'n1',
        unavailable: { codex: 'is unavailable', grok: 'is unavailable' },
      });
      assert.equal(lease?.provider, 'claude');
    });

    it('validates model ids consistently across queue and settings', async () => {
      const { queue, settings, projects } = t.services;
      const job = await enqueue('valid', { model: 'vendor/model:tag' });
      for (const model of ['bad\0id', 'x'.repeat(201)]) {
        await assert.rejects(enqueue('invalid', { model }));
        await assert.rejects(
          queue.setModel(job.id, { provider: 'codex', model }, by)
        );
        await assert.rejects(
          settings.update('swarm', { fallbacks: [`ollama:${model}`] })
        );
        await assert.rejects(
          settings.update('providers', { codex: { preferredModels: [model] } })
        );
        await assert.rejects(
          projects.update(project.id, {
            providerOverrides: { codex: { model } },
          })
        );
      }
    });

    it('preserves a null model across a preference change on rerun', async () => {
      const { queue, settings } = t.services;
      const job = await enqueue('default');
      const lease = await queue.lease({ nodeId: 'n1' });
      await queue.complete(job.id, String(lease?.leaseToken), {});
      await settings.update('providers', {
        codex: { preferredModels: ['new'] },
      });
      const copy = await queue.rerun(job.id, by);
      assert.equal(copy.model, null);
      const fresh = await enqueue('fresh');
      assert.equal(fresh.model, 'new');
    });

    it('snapshots preferences below explicit and project models and locks changes at lease', async () => {
      const { settings, projects, queue } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['first', 'second'] },
      });
      const preferred = await enqueue('preferred');
      assert.equal(preferred.model, 'first');
      await projects.update(project.id, {
        providerOverrides: { codex: { model: 'project' } },
      });
      const scoped = await enqueue('project');
      assert.equal(scoped.model, 'project');
      const explicit = await enqueue('explicit', { model: 'custom' });
      assert.equal(explicit.model, 'custom');
      const changed = await queue.setModel(
        preferred.id,
        { provider: 'codex' },
        by
      );
      assert.equal(changed.model, 'project');
      await queue.lease({ nodeId: 'n1' });
      await assert.rejects(
        queue.setModel(preferred.id, { provider: 'grok' }, by),
        /queued/
      );
    });
    it('skips unavailable accounts and preserves pins, capacity and model tags', async () => {
      const { settings, accounts, queue } = t.services;
      await assert.rejects(
        settings.update('swarm', { fallbacks: ['unknown:x'] })
      );
      await settings.update('swarm', {
        fallbacks: ['codex', 'grok', 'ollama:qwen3:8b'],
      });
      const account = await accounts.create({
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
    it('uses the next provider default on a CLI usage limit without skipping retry backoff', async () => {
      const { settings, queue } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      await settings.update('providers', {
        grok: { preferredModels: ['grok-4'] },
      });
      const job = await enqueue('cli');
      const first = await queue.lease({ nodeId: 'n1' });
      await queue.fail(job.id, String(first?.leaseToken), {
        error: 'weekly limit',
        usageLimited: { availableAt: t.clock.now() + 60000 },
      });
      const second = await queue.lease({ nodeId: 'n1' });
      assert.equal(second?.provider, 'grok');
      assert.equal(second?.model, 'grok-4');
      await queue.fail(job.id, String(second?.leaseToken), {
        error: 'retry',
        retryable: true,
      });
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
    });
    it('holds the jobs of a provider whose every account waits for a reset', async () => {
      const accounts = t.services.accounts;
      const a = await accounts.create({
        provider: 'claude',
        label: 'a',
        authKind: 'cli_login',
      });
      const b = await accounts.create({
        provider: 'claude',
        label: 'b',
        authKind: 'cli_login',
      });
      const until = t.clock.now() + 3_600_000;
      await accounts.setCooldown(a.id, { until, error: 'usage limit' });
      const pinned = await enqueue('pinned', {
        provider: 'claude',
        accountId: a.id,
      });
      const free = await enqueue('free', { provider: 'claude' });
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, free.id);

      await accounts.setCooldown(b.id, { until, error: 'usage limit' });
      const codex = await enqueue('codex', { provider: 'codex' });
      await enqueue('held', { provider: 'claude' });
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, codex.id);
      const none = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(none, null);

      t.clock.advance(3_600_000);
      const third = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(third?.id, pinned.id);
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
          metadata: { note: 'a\u0000b' },
        }
      );
      assert.equal(done.state, 'succeeded');
      assert.equal(done.resultSummary?.replaceAll('\u0000', ''), 'done');
      assert.equal(done.metadata.note, 'ab');
    });

    it('fails non-retryable errors terminally', async () => {
      await enqueue('broken');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      const failed = await t.services.queue.fail(
        String(leased?.id),
        String(leased?.leaseToken),
        {
          error: 'bad prompt',
          retryable: false,
        }
      );
      assert.equal(failed.state, 'failed');
      assert.equal(t.eventsOf('job.failed').length, 1);
      const retried = await t.services.queue.retry(failed.id, by);
      assert.equal(retried.state, 'queued');
      assert.equal(retried.error, null);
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
      assert.equal(requeued.attempts, 1);
      assert.equal(requeued.leaseNode, null);
      assert.equal(requeued.pid, null);
      assert.match(String(requeued.error), /lease expired/);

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
      const parked = await t.services.queue.reclaimExpired();
      assert.deepEqual(parked, { requeued: [], parked: [job.id] });
      assert.equal(t.eventsOf('job.requeued').length, 1);
      assert.equal(t.eventsOf('job.parked').length, 1);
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

    it('scrubs failed jobs before persistence and event delivery', async () => {
      const job = await enqueue('failure');
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.fail(job.id, String(lease?.leaseToken), {
        error: 'Bearer opaqueAgentFailure',
        retryable: false,
      });
      const stored = await t.store.get('SELECT error FROM jobs WHERE id = ?', [
        job.id,
      ]);
      const failed = t.eventsOf('job.failed');
      assert.equal(failed.length, 1);
      assert.doesNotMatch(
        JSON.stringify([stored, failed]),
        /opaqueAgentFailure/
      );
    });

    it('emits events only after commit', async () => {
      const events = [];
      t.events.on('job.queued', event => {
        events.push(event);
      });
      await assert.rejects(enqueue('x', { parentId: 'j_missing' }));
      assert.equal(events.length, 0);
      const rows = await t.services.eventsLog.list({ types: ['job.queued'] });
      assert.equal(rows.length, 0);
      await enqueue('y');
      assert.equal(events.length, 1);
    });
  });
}
