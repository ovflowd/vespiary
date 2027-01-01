import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { asDaemonReview } from '#test/daemon-review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { OTHER_NODE_WAIT_MS } from '../constants.mjs';

/** @import { StoreDriver } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { LeasedJob, Project } from '../types.d.ts' */

const by = { by: 'person:owner' };
const base = 'a'.repeat(40);
const commit = 'b'.repeat(40);

/** @param {TestServices} t - Services
 * @param {string} id - Satellite, new or reporting again
 * @param {string} [platform] - Its system
 * @returns {Promise<unknown>} The node */
const join = (t, id, platform) =>
  t.services.nodes.register({
    id,
    name: id,
    role: 'satellite',
    version: '1',
    platform,
    capabilities: ['agents'],
  });

/** @param {TestServices} t - Services
 * @param {string} nodeId - Satellite asking for work
 * @returns {Promise<LeasedJob | null>} */
const ask = (t, nodeId) =>
  t.services.queue.lease({ nodeId, noFileProjects: true });

/** @param {StoreDriver} driver - Store
 * @returns {Promise<{t:TestServices,project:Project}>} A git project */
async function cluster(driver) {
  const t = await createTestServices({ driver });
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
  });
  return { t, project };
}

/** @param {TestServices} t - Services
 * @param {Project} project - Repository
 * @param {Record<string,unknown>} [options] - Job options
 * @returns {ReturnType<TestServices['services']['queue']['enqueue']>} The job */
const enqueue = (t, project, options) =>
  t.services.queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit', ...options },
    by
  );

/** @param {TestServices} t - Services
 * @param {LeasedJob | null} job - Leased job
 * @param {Record<string,unknown>} [metadata] - What the run reports
 * @param {string} [resultSummary] - Its reply
 * @returns {Promise<unknown>} The completed job */
async function finish(t, job, metadata, resultSummary = 'done') {
  assert.ok(job?.leaseToken);
  return t.services.queue.complete(job.id, job.leaseToken, {
    resultSummary,
    metadata,
  });
}

/** @param {TestServices} t - Services
 * @param {Project} project - Repository
 * @param {string} nodeId - Satellite that does the work
 * @returns {Promise<string>} A finished, pushed job */
async function written(t, project, nodeId) {
  const work = await enqueue(t, project);
  const leased = await ask(t, nodeId);
  assert.equal(leased?.id, work.id);
  await finish(t, leased, {
    baseCommit: base,
    commit,
    commits: 1,
    committed: true,
    pushed: true,
  });
  return work.id;
}

/** @param {TestServices} t - Services
 * @param {Project} project - Repository
 * @param {string} parentId - Reviewed job
 * @returns {ReturnType<typeof enqueue>} The review */
const review = (t, project, parentId) =>
  enqueue(t, project, { kind: 'review', mode: 'ro', parentId });

for (const driver of DRIVERS) {
  it(`ends a job's agent tokens with its lease (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'sat');
    const { queue, tokens } = t.services;
    /** @param {(job: LeasedJob) => Promise<unknown>} end - Ends the lease */
    const ends = async end => {
      await enqueue(t, made.project, { maxAttempts: 3 });
      const job = await ask(t, 'sat');
      assert.ok(job);
      const token = await tokens.create({
        label: 'job',
        role: 'agent',
        scope: `job:${job.id}`,
      });
      await end(job);
      const found = await tokens.verify(token.token);
      assert.equal(found, null);
      await queue.cancel(job.id, by).catch(() => {});
    };

    await ends(job => finish(t, job));
    await ends(job => queue.cancel(job.id, by));
    await ends(job =>
      queue.fail(job.id, String(job.leaseToken), { error: 'broke' })
    );
    await ends(job =>
      queue.fail(job.id, String(job.leaseToken), {
        error: 'broke',
        retryable: true,
      })
    );
    await ends(async job => {
      t.clock.advance(6 * MINUTE_MS);
      const { requeued } = await queue.reclaimExpired();
      assert.deepEqual(requeued, [job.id]);
    });
  });

  it(`moves no job of a hosted model to a Mac on what it reports (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'mac', 'darwin');
    await t.services.settings.update('swarm', {
      fallbacks: ['ollama:qwen:8b'],
    });
    await enqueue(t, made.project, { provider: 'claude' });
    const none = await t.services.queue.lease({
      nodeId: 'mac',
      noFileProjects: true,
      unavailable: { claude: 'is disabled' },
    });
    assert.equal(none, null);
  });

  it(`gives a review to another satellite than the one that wrote the work (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'author');
    const work = await written(t, made.project, 'author');
    await join(t, 'other');
    const queued = await review(t, made.project, work);

    const own = await ask(t, 'author');
    assert.equal(own, null);
    const leased = await ask(t, 'other');
    assert.equal(leased?.id, queued.id);
    assert.equal(leased?.metadata.ownWork, undefined);
    await asDaemonReview(t.store, queued.id);
    await finish(t, leased, { baseCommit: commit }, 'APPROVED');

    const counts = await t.services.jobs.independentReview({
      id: work,
      head: commit,
      review: queued.id,
    });
    assert.equal(counts, true);
  });

  it(`waits for no node that runs no jobs (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'author');
    const work = await written(t, made.project, 'author');
    await t.services.nodes.register({
      id: 'hub',
      name: 'hub',
      role: 'standalone',
      version: '1',
      capacity: 0,
      capabilities: ['agents'],
    });
    const queued = await review(t, made.project, work);

    const leased = await ask(t, 'author');

    assert.equal(leased?.id, queued.id);
  });

  for (const [name, others, wait] of /** @type {const} */ ([
    ['no other node is there', false, 0],
    ['another node has not taken it for a while', true, OTHER_NODE_WAIT_MS],
  ])) {
    it(`asks a person about work its writer reviewed, as ${name} (${driver})`, async () => {
      const made = await cluster(driver);
      await using t = made.t;
      await join(t, 'author');
      const work = await written(t, made.project, 'author');
      const queued = await review(t, made.project, work);
      if (others) {
        await join(t, 'other');
        const early = await ask(t, 'author');
        assert.equal(early, null);
        t.clock.advance(wait);
        await join(t, 'other');
      }

      const leased = await ask(t, 'author');
      assert.equal(leased?.id, queued.id);
      assert.equal(leased?.metadata.ownWork, true);
      await finish(t, leased, { baseCommit: commit }, 'APPROVED');

      const counts = await t.services.jobs.independentReview({
        id: work,
        head: commit,
        review: queued.id,
      });
      assert.equal(counts, false);
    });
  }

  /** @type {[string,(id:string)=>Record<string,unknown>][]} */
  const derived = [
    ['a sub-job asked for it', id => ({ by: `job:${id}` })],
    ['it repeats it', id => ({ metadata: { rerunOf: id } })],
    [
      'it starts from its branch',
      id => ({
        baseRef: `refs/heads/vespiary/${id}`,
      }),
    ],
    ['it starts from its commit', () => ({ baseRef: commit })],
    [
      'it repairs its checks',
      id => ({
        parentId: id,
        baseRef: commit,
        metadata: { repairFrom: base },
      }),
    ],
  ];
  for (const [how, later] of derived) {
    it(`keeps the author where ${how} (${driver})`, async () => {
      const made = await cluster(driver);
      await using t = made.t;
      await join(t, 'author');
      const work = await written(t, made.project, 'author');
      await join(t, 'other');
      await join(t, 'third');
      const { by: asker = 'person:owner', ...options } =
        /** @type {Record<string,any>} */ (later(work));
      const job = await t.services.queue.enqueue(
        { project: made.project.id, title: 'on', prompt: 'edit', ...options },
        { by: asker }
      );
      const run = await ask(t, 'other');
      assert.equal(run?.id, job.id);
      await finish(t, run, { baseCommit: commit, commit: 'd'.repeat(40) });
      await review(t, made.project, job.id);

      const own = await ask(t, 'author');

      assert.equal(own, null);
    });
  }

  it(`takes over no author from a start on landed work (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'author');
    const work = await written(t, made.project, 'author');
    await t.services.audit.record({
      actor: 'merge-queue',
      via: 'merge-queue',
      action: 'merge.landed',
      target: work,
    });
    await join(t, 'other');
    await join(t, 'third');
    const next = await enqueue(t, made.project, { baseRef: commit });
    const run = await ask(t, 'other');
    assert.equal(run?.id, next.id);
    await finish(t, run, { baseCommit: commit, commit: 'd'.repeat(40) });
    const queued = await review(t, made.project, next.id);

    const leased = await ask(t, 'author');

    assert.equal(leased?.id, queued.id);
    assert.equal(leased?.metadata.ownWork, undefined);
  });

  it(`waits for no satellite that wrote a part of the work too (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'first');
    const work = await written(t, made.project, 'first');
    await join(t, 'second');
    const fix = await enqueue(t, made.project, { parentId: work });
    const fixing = await ask(t, 'second');
    assert.equal(fixing?.id, fix.id);
    await finish(t, fixing, { baseCommit: commit, commit: 'd'.repeat(40) });
    const queued = await review(t, made.project, fix.id);

    const leased = await ask(t, 'first');

    assert.equal(leased?.id, queued.id);
    assert.equal(leased?.metadata.ownWork, true);
  });

  it(`counts who held the work or what it continues as its author (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'first');
    const queued = await enqueue(t, made.project, { maxAttempts: 3 });
    const lost = await ask(t, 'first');
    await t.services.queue.fail(queued.id, String(lost?.leaseToken), {
      error: 'broke',
      retryable: true,
    });
    t.clock.advance(MINUTE_MS);
    await join(t, 'second');
    const taken = await ask(t, 'second');
    assert.equal(taken?.id, queued.id);
    await finish(t, taken, { baseCommit: base, commit, pushed: true });
    const fix = await enqueue(t, made.project, { parentId: queued.id });
    const fixing = await ask(t, 'second');
    assert.equal(fixing?.id, fix.id);
    await finish(t, fixing, {
      baseCommit: base,
      commit: 'c'.repeat(40),
      pushed: true,
    });
    await join(t, 'first');
    await join(t, 'third');

    for (const work of [queued, fix]) {
      const waiting = await review(t, made.project, work.id);
      const own = await ask(t, 'first');
      assert.equal(own, null, work.title);
      await t.services.queue.cancel(waiting.id, by);
    }
  });

  it(`notes the satellite that ran a step of a repair (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'sat');
    await enqueue(t, made.project, {
      mode: 'ro',
      metadata: { hunkOnly: true },
    });

    const leased = await ask(t, 'sat');

    assert.deepEqual(leased?.metadata.ranOn, ['sat']);
  });

  it(`drops the mark of an earlier holder once another node reviews (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'author');
    const work = await written(t, made.project, 'author');
    const queued = await review(t, made.project, work);
    const own = await ask(t, 'author');
    assert.equal(own?.metadata.ownWork, true);
    await t.services.queue.fail(queued.id, String(own?.leaseToken), {
      error: 'broke',
      retryable: true,
    });
    t.clock.advance(MINUTE_MS);

    const taken = await t.services.queue.lease({ nodeId: 'primary' });

    assert.equal(taken?.id, queued.id);
    assert.equal(taken?.metadata.ownWork, undefined);
  });

  it(`trusts a reported review start only where an approval or the target has it (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'sat');
    const first = await written(t, made.project, 'sat');
    const unproven = await review(t, made.project, first);
    assert.equal(unproven.metadata.checkReviewBase, true);
    const leased = await ask(t, 'sat');
    await finish(t, leased, { baseCommit: commit }, 'VERDICT: APPROVED');
    const stored = await t.services.jobs.get(unproven.id);
    // An approval by the writer of the work proves nothing.
    assert.equal(stored.metadata.ownWork, true);

    /** @returns {Promise<Record<string,unknown>>} Review of work that started at the approved commit */
    const followUp = async () => {
      const job = await enqueue(t, made.project, { followUpOf: first });
      const run = await ask(t, 'sat');
      assert.equal(run?.id, job.id);
      await finish(t, run, { baseCommit: commit, commit: 'c'.repeat(40) });
      const next = await review(t, made.project, job.id);
      await t.services.queue.cancel(next.id, by);
      return next.metadata;
    };

    const before = await followUp();
    assert.equal(before.checkReviewBase, true);
    await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      JSON.stringify({
        ...stored.metadata,
        ownWork: undefined,
        byHand: undefined,
        verdict: 'APPROVED',
      }),
      unproven.id,
    ]);
    const after = await followUp();
    assert.equal(after.checkReviewBase, false);
  });

  it(`takes the branch of finished work from what was asked (${driver})`, async () => {
    const made = await cluster(driver);
    await using t = made.t;
    await join(t, 'sat');
    const work = await enqueue(t, made.project);
    const leased = await ask(t, 'sat');
    await finish(t, leased, { checkedOutBase: 'release', commit });
    const bases = await t.services.jobs.workBases(made.project, [work.id]);
    assert.equal(bases.get(work.id), 'main');
  });
}
