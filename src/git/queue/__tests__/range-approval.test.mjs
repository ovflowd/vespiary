import assert from 'node:assert/strict';
import { it } from 'node:test';

import { asDaemonReview } from '#test/daemon-review.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { fileDecision } from '../landing-decision.mjs';
import { digest } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { standsOn } from '../range-approval.mjs';
import { readLane } from '../state.mjs';
import { targetOf } from './merge-repo.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';
import { entriesOf, lab } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Entry, Lane } from '../types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */
/** @typedef {{id:string,branch:string|null,commit:string}} Below */

// Not the owner who gives the standing approval: nobody approves their own work.
const author = { by: 'test' };
const reviewer = { by: 'person:operator' };

/**
 * Approved work, pushed, on top of work that nobody pushed or reviewed, in a
 * queue that lands on a standing approval.
 * @param {TestServices} t - Scratch home
 * @param {boolean} [deep] - The lower work is on such work itself
 * @returns {Promise<Lab & { bottom: Below | undefined, lower: Below,
 * upper: Job, below: string, head: string,
 * approve: (id: string, at: string,
 * by?: {by:string,tokenId?:string}) => Promise<Job>,
 * settle: () => Promise<Entry> }>} The queue, the stack and how to drive it
 */
async function stack(t, deep) {
  const repo = await lab(t, {});
  const { p, queue, work, commit, run, source, ctx } = repo;
  const finish = completeQueuedJob(queue, source, { markRunning: true });
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const start = await targetOf(t.paths.home, run);
  await work('switch', '-qC', 'lower', start);
  /**
   * @param {string} name - Its file and published name
   * @param {string} baseCommit - Where it starts
   * @param {{followUpOf?:string,baseRef?:string|null}} [on] - Work below it
   * @returns {Promise<{id:string,branch:string|null,commit:string}>} Finished
   * work that nobody pushed
   */
  async function unpushed(name, baseCommit, on) {
    const { id } = await queue.enqueue({ ...input, ...on }, author);
    const tip = await commit(name, { [name]: `${name}\n` });
    const { branch } = await finish('Done', {
      commit: tip,
      baseCommit,
      pushed: false,
      mergeBranch: `vespiary-${name}`,
    });
    return { id, branch, commit: tip };
  }
  let bottom;
  let on;
  if (deep) {
    bottom = await unpushed('bottom', start);
    on = { followUpOf: bottom.id, baseRef: bottom.branch };
  }
  const lower = await unpushed('lower', bottom?.commit ?? start, on);
  const below = lower.commit;
  const upper = await queue.enqueue(
    { ...input, followUpOf: lower.id, baseRef: lower.branch },
    author
  );
  const head = await commit('upper', { upper: 'upper\n' });
  await work('push', '-q', 'origin', `${head}:refs/heads/vespiary-upper`);
  await finish('Done', {
    commit: head,
    baseCommit: below,
    pushed: true,
    mergeBranch: 'vespiary-upper',
  });
  /**
   * @param {string} id - Reviewed work
   * @param {string} at - Its commit
   * @param {{by:string,tokenId?:string}} [by] - Who asks for the review
   * @returns {Promise<Job>} The review
   */
  async function approve(id, at, by = reviewer) {
    const queued = await queue.enqueue(
      { ...input, kind: 'review', parentId: id, mode: 'ro' },
      by
    );
    await asDaemonReview(t.store, queued.id);
    return finish('APPROVED', {
      baseCommit: at,
      mergeSource: digest(source),
    });
  }
  await approve(upper.id, head);
  await control(ctx, { action: 'add', id: upper.id }, 'owner', true);

  /** @returns {Promise<Entry>} The upper entry once
   * the queue has nothing left to do for it */
  async function settle() {
    for (let i = 0; i < 40; i++) {
      await processProject(ctx, p);
      const entries = await entriesOf(repo);
      const entry = entries.get(upper.id);
      assert.ok(entry);
      const asked = entry.state === 'needs decision' && !entry.approved;
      if (asked || ['landed', 'failed'].includes(entry.state)) {
        return entry;
      }
      await repo.serve();
    }
    return assert.fail('The entry never settled');
  }

  return { ...repo, bottom, lower, upper, below, head, approve, settle };
}

it('asks a person for work on top of work that is neither landed nor approved', async () => {
  await using t = await createTestServices();
  const s = await stack(t);

  const entry = await s.settle();

  assert.equal(entry.state, 'needs decision', entry.reason);
  // Its approval starts where the lower work ends.
  assert.equal(entry.reviewedBase, s.below);
  const note = `stands on work that has not landed: job ${s.lower.id}.`;
  assert.ok(entry.reason?.includes(note), entry.reason);
  // What the queue landed is no longer below anything.
  /**
   * @param {string} id - Job of a landed entry
   * @returns {Lane} A queue that landed the lower commit for that job
   */
  const landed = id =>
    /** @type {Lane} */ ({
      entries: [{ id, head: s.below, state: 'landed' }],
    });
  const lane = await readLane(s.ctx, s.p);
  const waiting = await standsOn(s.ctx, lane, entry.review);
  const gone = await standsOn(s.ctx, landed(s.lower.id), entry.review);
  const other = await standsOn(s.ctx, landed(s.upper.id), entry.review);
  assert.equal(waiting?.job, s.lower.id);
  assert.equal(gone, undefined);
  assert.equal(other?.job, s.lower.id);
  const card = await t.services.approvals.get(String(entry.decisionRef));
  assert.ok(String(card.detail.context).includes(note), JSON.stringify(card));

  const { base: expected, candidate } = entry;
  const input = { action: /** @type {const} */ ('approve'), id: s.upper.id };
  await control(s.ctx, { ...input, expected, candidate }, reviewer.by, true);
  const approved = await s.settle();
  assert.equal(approved.state, 'landed', approved.reason);
});

it('lands it on the standing approval once the lower work has its own', async () => {
  await using t = await createTestServices();
  const s = await stack(t);
  await s.approve(s.lower.id, s.below);

  const entry = await s.settle();

  assert.equal(entry.state, 'landed', entry.reason);
  const lane = await readLane(s.ctx, s.p);
  assert.equal(lane.entries.length, 1);
});

it('asks a person while what the lower work stands on is for an issue', async () => {
  await using t = await createTestServices();
  const s = await stack(t);
  await s.approve(s.lower.id, s.below);
  const { metadata } = await t.services.jobs.get(s.lower.id);
  // As when somebody adds it to a task from an issue after the upper work.
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ ...metadata, issueTask: 'held' }),
    s.lower.id,
  ]);

  const entry = await s.settle();

  assert.equal(entry.state, 'needs decision', entry.reason);
  assert.ok(entry.reason?.includes(`job ${s.lower.id}.`), entry.reason);
});

it('asks a person while what the lower work stands on is not approved', async () => {
  await using t = await createTestServices();
  const s = await stack(t, true);
  await s.approve(s.lower.id, s.below);

  const entry = await s.settle();

  assert.equal(entry.state, 'needs decision', entry.reason);
  assert.ok(entry.reason?.includes(`job ${s.bottom?.id}.`), entry.reason);
});

// A program writes the prompt of the review it asks for.
for (const [who, by] of Object.entries({
  'a job': { by: 'job:j_program' },
  'a program of a person': { ...reviewer, tokenId: 'token' },
})) {
  it(`asks a person when ${who} asked for the approval of the lower work`, async () => {
    await using t = await createTestServices();
    const s = await stack(t);
    await s.approve(s.lower.id, s.below, by);

    const entry = await s.settle();

    assert.equal(entry.state, 'needs decision', entry.reason);
    assert.ok(entry.reason?.includes(`job ${s.lower.id}.`), entry.reason);
  });
}

it('ends on records that stand on each other', async () => {
  await using t = await createTestServices();
  const s = await stack(t);
  const review = await s.approve(s.lower.id, s.below);
  const reviewStandIn = { job: s.upper.id, commit: s.head };
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ ...review.metadata, reviewStandIn }),
    review.id,
  ]);

  const entry = await s.settle();

  assert.equal(entry.state, 'landed', entry.reason);
});

it('puts the note on a card that the work filed itself', async () => {
  await using t = await createTestServices();
  const s = await stack(t);
  const { candidate = '', decisionRef: asked } = await s.settle();
  // As while a standing approval waits for checks: the queue has not asked yet.
  const first = await t.services.approvals.get(String(asked));
  await t.services.approvals.cancel(first.id, { by: 'merge-queue' });
  const filed = await fileDecision(
    s.ctx,
    {
      title: 'Land it',
      context: 'All good.',
      options: [
        {
          label: 'Land tested commit',
          consequence: 'Lands.',
          action: { type: 'land', workItem: s.upper.id, sha: candidate },
        },
        { label: 'Keep parked', consequence: 'Waits.' },
      ],
      work_ref: s.upper.id,
      expires_in: 3600,
      default: 'Keep parked',
    },
    { by: `job:${s.upper.id}` }
  );

  await processProject(s.ctx, s.p);

  const entries = await entriesOf(s);
  const { decisionRef } = entries.get(s.upper.id) ?? {};
  const card = await t.services.approvals.get(String(decisionRef));
  assert.notEqual(card.ref, filed.ref);
  assert.ok(
    String(card.detail.context).includes(`not landed: job ${s.lower.id}.`),
    JSON.stringify(card.detail)
  );
});
