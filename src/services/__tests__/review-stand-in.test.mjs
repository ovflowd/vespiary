import assert from 'node:assert/strict';
import { it } from 'node:test';

import { digest } from '#git/queue/policy.mjs';
import { completeQueuedJob } from '#src/git/queue/__tests__/queue-fixture.mjs';
import { finish, publishedReviewSource } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Job, Project, Services } from '../types.d.ts' */
/** @typedef {{project:Project,lower:Job,queue:Services['queue'],
 * jobs:Services['jobs'],upper:()=>Promise<Job>,
 * review:(of:Job,metadata?:Record<string,unknown>)=>Promise<Job>,
 * work:(given?:object,metadata?:object)=>Promise<Job>,
 * change:(id:string,set:string,...values:unknown[])=>Promise<unknown>}} Stack */

const actor = { by: 'person:operator' };
const commit = 'a'.repeat(40);

/**
 * Work on a branch that was not pushed, and how to stack on it and review.
 * @param {TestServices} t - Scratch home
 * @returns {Promise<Stack>} The lower work and the helpers
 */
async function stacked(t) {
  const { queue, projects, jobs } = t.services;
  const source = 'https://example.test/demo.git';
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    providerOverrides: { review: { enabled: false } },
  });
  const complete = completeQueuedJob(queue, source, { markRunning: true });
  const input = { project: project.id, title: 'work', prompt: 'edit' };
  /**
   * @param {object} [given] - Job options
   * @param {object} [metadata] - What its node reports
   * @returns {Promise<Job>} Finished writing work
   */
  async function work(given, metadata) {
    const job = await queue.enqueue({ ...input, ...given }, actor);
    return complete('done', {
      commit,
      pushed: false,
      mergeBranch: `vespiary/${job.id}`,
      ...metadata,
    });
  }
  const lower = await work();
  /** @returns {Promise<Job>} Work on top of the lower branch */
  const upper = () =>
    work(
      { followUpOf: lower.id, baseRef: lower.branch },
      { commit: 'b'.repeat(40), baseCommit: commit }
    );
  /**
   * @param {Job} of - Reviewed work
   * @param {Record<string,unknown>} [metadata] - What the caller claims
   * @returns {Promise<Job>} A queued review
   */
  const review = (of, metadata) =>
    queue.enqueue(
      { ...input, kind: 'review', parentId: of.id, metadata },
      actor
    );
  /**
   * @param {string} id - Job
   * @param {string} set - Columns to change
   * @param {unknown[]} values - Their values
   * @returns {Promise<unknown>} When they are written
   */
  const change = (id, set, ...values) =>
    t.store.run(`UPDATE jobs SET ${set} WHERE id=?`, [
      ...values.map(String),
      id,
    ]);
  return { project, lower, upper, review, work, change, jobs, queue };
}

it('sends the commit of the job that owns the unpushed branch', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);
  const upper = await s.upper();

  const review = await s.review(upper);
  const leased = await s.queue.lease({ nodeId: 'node' });

  assert.equal(review.metadata.reviewBaseRef, s.lower.branch);
  assert.deepEqual(review.metadata.reviewStandIn, {
    job: s.lower.id,
    commit,
  });
  assert.equal(leased?.id, review.id);
  assert.equal(leased.standIn, commit);
  assert.equal(leased.metadata.reviewStacked, true);
  assert.ok(
    leased.prompt.includes(
      `stands on work that has not landed: job ${s.lower.id}. Its commit ${commit}`
    ),
    leased.prompt
  );
  const stored = await s.jobs.get(review.id);
  assert.equal(stored.prompt, 'edit');
});

/** @type {Record<string, (s: Stack) => Promise<unknown>>} */
const unusable = {
  'was pushed': s =>
    s.change(
      s.lower.id,
      'metadata=?',
      JSON.stringify({ ...s.lower.metadata, pushed: true })
    ),
  'was made from another repository': s =>
    s.change(
      s.lower.id,
      'metadata=?',
      JSON.stringify({ ...s.lower.metadata, mergeSource: digest('other') })
    ),
  'did not succeed': s => s.change(s.lower.id, 'state=?', 'failed'),
  'wrote nothing': s => s.change(s.lower.id, 'mode=?', 'ro'),
  'was a review': s => s.change(s.lower.id, 'kind=?', 'review'),
  'is one of two that own the branch': async s => {
    const other = await s.work();
    await s.change(other.id, 'branch=?', s.lower.branch);
  },
};

for (const [name, spoil] of Object.entries(unusable)) {
  it(`sends no commit when the job below ${name}`, async () => {
    await using t = await createTestServices();
    const s = await stacked(t);
    const upper = await s.upper();
    await spoil(s);

    const review = await s.review(upper, {
      reviewStandIn: { job: s.lower.id, commit },
    });

    assert.equal(review.metadata.reviewStandIn, undefined);
  });
}

it('takes no commit that a caller claims', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);

  const review = await s.queue.enqueue(
    {
      project: s.project.id,
      title: 'review',
      prompt: 'review',
      kind: 'review',
      metadata: { reviewStandIn: { job: s.lower.id, commit } },
    },
    actor
  );

  assert.equal(review.metadata.reviewStandIn, undefined);
});

it('takes no commit of a job of another project', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);
  const upper = await s.upper();
  const other = await t.services.projects.create({
    name: 'other',
    sourceKind: 'git',
    source: 'https://example.test/demo.git',
    defaultBranch: 'main',
  });
  await s.change(s.lower.id, 'project_id=?', other.id);

  const review = await s.review(upper);

  assert.equal(review.metadata.reviewStandIn, undefined);
});

it('keeps the commit of the queued review, and takes a new round for the next', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);
  const upper = await s.upper();
  const first = await s.review(upper);
  await s.queue.cancel(first.id, actor);
  const queued = await s.review(upper);
  await s.queue.cancel(queued.id, actor);

  // A round of the same review loop writes on the same branch.
  const round = await s.work({}, { commit: 'c'.repeat(40) });
  await s.change(
    round.id,
    'branch=?, review_root=?',
    s.lower.branch,
    s.lower.id
  );
  const next = await s.review(upper);

  const kept = await s.jobs.get(queued.id);
  assert.deepEqual(kept.metadata.reviewStandIn, { job: s.lower.id, commit });
  assert.deepEqual(next.metadata.reviewStandIn, {
    job: round.id,
    commit: 'c'.repeat(40),
  });
});

it('says on the card of a review loop what the work stands on', async () => {
  await using t = await createTestServices();
  const { queue, projects, reviews, approvals } = t.services;
  const { source, commit: head } = await publishedReviewSource(t);
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    providerOverrides: {
      review: { maxRounds: 1, convergence: 'strict', autoExtend: false },
    },
  });
  const mergeSource = digest(project.source);
  const input = { project: project.id, title: 'work', prompt: 'edit' };
  const lower = await queue.enqueue(input, actor);
  await t.services.reviews.stop(lower.id);
  await finish(t, 'done', { commit: head, pushed: false, mergeSource });
  const { branch } = await t.services.jobs.get(lower.id);
  const upper = await queue.enqueue(
    { ...input, followUpOf: lower.id, baseRef: branch },
    actor
  );
  await finish(t, 'done', { commit: head, pushed: false, mergeSource });
  await reviews.tick();
  await finish(
    t,
    `1. src/job.mjs:9 - crash\nRelease blocker: yes\nReproduction: open\nSuggested fix: check\nVERDICT: CHANGES REQUESTED ${head}`,
    { baseCommit: head, mergeSource }
  );
  await reviews.tick();

  const [request] = await approvals.list({ jobId: upper.id });

  assert.ok(
    request.summary.includes(
      `stands on work that has not landed: job ${lower.id}.`
    ),
    request.summary
  );
});

it('sends it with the lease also when the reviewed job no longer counts', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);
  const upper = await s.upper();
  await s.review(upper);
  await s.change(upper.id, 'state=?', 'failed');

  const leased = await s.queue.lease({ nodeId: 'node' });

  assert.equal(leased?.standIn, commit);
});

it('sends no commit of an earlier round while the newest has not succeeded', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);
  const upper = await s.upper();
  const round = await s.work({}, { commit: 'c'.repeat(40) });
  await s.change(
    round.id,
    'branch=?, review_root=?',
    s.lower.branch,
    s.lower.id
  );

  for (const state of ['failed', 'queued', 'running', 'cancelled']) {
    await s.change(round.id, 'state=?', state);
    const review = await s.review(upper);
    await s.queue.cancel(review.id, actor);

    assert.equal(review.metadata.reviewStandIn, undefined, state);
  }
});

it('sends no commit of an earlier round while a newer one runs', async () => {
  await using t = await createTestServices();
  const s = await stacked(t);
  const upper = await s.upper();
  const round = await s.queue.enqueue(
    { project: s.project.id, title: 'round', prompt: 'edit' },
    actor
  );
  await s.change(round.id, 'review_root=?', s.lower.id);
  const held = await s.queue.lease({ nodeId: 'node' });
  assert.equal(held?.id, round.id);
  await s.queue.markRunning(round.id, held.leaseToken, {
    branch: s.lower.branch,
  });

  const review = await s.review(upper);

  assert.equal(review.metadata.reviewStandIn, undefined);
});
