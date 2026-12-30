import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { providerId } from '#config/fields.mjs';
import { reviewPaths } from '#executor/worktree.mjs';
import { discover } from '#git/queue/enrollment.mjs';
import { digest } from '#git/queue/policy.mjs';
import { readLane, reviewed as queueReview } from '#git/queue/state.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import {
  approved as approvalReport,
  awaitRetry,
  block,
  by,
  finding,
  finish,
  head,
  inspected,
  paths,
  publishedReviewSource,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { shipAnswer, startTieBreak, startTriage } from './review-fixture.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */

for (const autoExtend of [false, true]) {
  it(`offers to accept findings after triage and files them only then (autoExtend ${autoExtend})`, () =>
    acceptAfterTriage(autoExtend));
}

/** Off, triage runs at its round. On, only before the one question.
 * @param {boolean} autoExtend - Whether Vespiary gives rounds itself
 * @returns {Promise<void>} */
async function acceptAfterTriage(autoExtend) {
  await using t = await createTestServices();
  const {
    reviews,
    queue,
    approvals,
    jobs,
    followups,
    settings,
    projects,
    nodes,
  } = t.services;
  await nodes.register({
    id: 'node',
    name: 'Review runner',
    role: 'member',
    version: '1',
    platform: 'linux',
  });
  const { repo, source, commit } = await publishedReviewSource(t);
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue: { enabled: true },
      review: { convergence: 'converge', softLimit: 1, autoExtend },
    },
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  git(repo, ['branch', `vespiary/${root.id}`, 'topic']);
  await finish(t, 'done', {
    commit,
    pushed: true,
    mergeSource: digest(project.source),
  });
  await settings.update('swarm', {
    fallbacks: ['claude'],
    ...(autoExtend && { review: { maxTotalRounds: 1 } }),
  });
  const reviewed = { baseCommit: commit, mergeSource: digest(project.source) };
  const item = finding();
  await reviews.tick();
  await finish(t, report(commit, [item]), reviewed);
  await reviews.tick();
  const [triage] = await queue.list();
  assert.equal(triage.createdBy, 'review-triage');
  assert.match(triage.prompt, /inspected/);
  assert.match(triage.prompt, new RegExp(item.id));
  await finish(
    t,
    block('vespiary-triage', {
      version: 1,
      inspected: { ...inspected, sha: commit },
      head: commit,
      status: 'complete',
      answers: [
        {
          id: item.id,
          severity: 'low',
          reachable: 'multi-actor race',
          ship: true,
          justification: 'Requires two actors.',
        },
      ],
    }),
    reviewed
  );
  await reviews.tick();
  const waiting = await jobs.get(root.id);
  assert.equal(waiting.autopilot?.status, 'needs owner');
  const approval = await approvals.get(String(waiting.autopilot?.approvalId));
  const offer = await approvals.reviewOffer(approval);
  assert.deepEqual(offer.detail.choices, [
    'land',
    'another',
    'three',
    'sweep',
    'cancel',
  ]);
  const scope = { projects: [root.projectId] };
  const before = await followups.list(scope, { limit: 1 });
  assert.equal(before.items.length, 0);
  const person = await t.services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const choice = /** @type {const} */ ({ reviewChoice: 'land', approve: true });
  const decision = {
    ...choice,
    by: 'passkey:owner',
    principal: person.id,
    roles: ['owner'],
    via: 'web',
  };
  await assert.rejects(approvals.decide(approval.id, decision), /passkey/);
  await approvals.decide(approval.id, { ...decision, passkeyConfirmed: true });
  await reviews.tick();
  const approved = await jobs.get(root.id);
  assert.equal(approved.autopilot?.approvedSha, commit);
  const after = await followups.list(scope, { limit: 1 });
  assert.equal(after.items[0].rule, 'triaged-release');
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, log: console })
  );
  await discover(ctx);
  const lane = await readLane(ctx, project);
  assert.deepEqual(
    lane.entries.map(e => [e.id, e.review, e.head]),
    [[root.id, approval.detail.reviewId, commit]]
  );
  const review = await queueReview(ctx, project, approved);
  assert.equal(review.metadata.verdict, 'CHANGES REQUESTED');
  assert.equal(review.metadata.reviewBlocked, true);
  const independent = await jobs.independentReview(lane.entries[0]);
  assert.equal(independent, false);
  await assert.rejects(
    queueReview(ctx, project, {
      ...approved,
      metadata: { ...approved.metadata, commit: 'e'.repeat(40) },
    }),
    /different round/
  );
  await t.services.people.create({ name: 'Other owner', roles: ['owner'] });
  await t.services.people.update(person.id, { roles: ['member'] });
  await assert.rejects(
    queueReview(ctx, project, approved),
    /may no longer do so in this project/
  );
}

it('keeps the round and the owner request when a triage job runs again', async () => {
  await using t = await createTestServices();
  const { reviews, queue, approvals, jobs } = t.services;
  const { root, original } = await startTriage(t);
  const [triage] = await queue.list({ state: 'queued' });
  assert.equal(triage.createdBy, 'review-triage');
  const pilot = async () => {
    const job = await jobs.get(root.id);
    assert.ok(job.autopilot);
    return job.autopilot;
  };

  await queue.park(triage.id, by);
  await queue.resume(triage.id, by);
  await reviews.tick();
  const resumed = await pilot();
  assert.equal(resumed.status, 'triage');
  assert.equal(resumed.triageId, triage.id);
  assert.equal(resumed.reviewId, original.id);

  await queue.cancel(triage.id, by);
  await reviews.tick();
  const waiting = await pilot();
  assert.equal(waiting.status, 'needs owner');
  await assert.rejects(queue.rerun(triage.id, by), {
    code: 'E_CONFLICT',
    message: /review loop starts triage itself/,
  });
  await queue.resume(triage.id, by);
  await reviews.tick();
  const after = await pilot();
  assert.equal(after.status, 'needs owner');
  assert.deepEqual(
    after.history?.map(round => round.reviewId),
    [original.id]
  );
  const approval = await approvals.get(String(waiting.approvalId));
  assert.equal(approval.state, 'pending');
});

it('withholds approval when triage or a tie-break lacks an independent reviewer', async t => {
  for (const stage of ['triage', 'tie-break']) {
    for (const fallback of [false, true]) {
      const label = fallback
        ? 'original execution target'
        : 'no available target';
      await t.test(`${stage}: ${label}`, async () => {
        await using db = await createTestServices();
        const { queue, reviews, jobs } = db.services;
        const item = finding();
        const triage = stage === 'triage';
        const start = triage
          ? () => startTriage(db, {}, fallback)
          : () => startTieBreak(db, fallback);
        const { root, original } = await start();
        const [child] = await queue.list({ state: 'queued' });
        if (fallback) {
          assert.notEqual(child.provider, original.provider);
          await queue.setModel(
            child.id,
            { provider: providerId.parse(original.provider) },
            by
          );
          const answer = triage
            ? block('vespiary-triage', {
                version: 1,
                inspected,
                head,
                status: 'complete',
                answers: [shipAnswer(item)],
              })
            : `B1 dismissed: checked the caller\n${approvalReport}`;
          await finish(db, answer, {
            baseCommit: head,
            model: original.metadata.model,
          });
          await reviews.tick();
        } else {
          assert.equal(child, undefined);
        }
        const saved = await jobs.get(root.id);
        const pilot = saved.autopilot;
        const expected = fallback ? stage : 'needs owner';
        assert.equal(pilot?.status, expected);
        if (expected === 'needs owner') {
          assert.match(pilot?.reason ?? '', /independent/i);
        }
        assert.equal(pilot?.approvedSha, undefined);
      });
    }
  }
});

it('requires an approved review even after automatic triage approval', async t => {
  for (const autoQueue of [false, true]) {
    await t.test(`autoQueue ${autoQueue}`, async () => {
      await using db = await createTestServices();
      const { root, item } = await startTriage(db, { autoQueue });
      const { reviews, jobs, kv } = db.services;
      await finish(
        db,
        block('vespiary-triage', {
          version: 1,
          inspected,
          head,
          status: 'complete',
          answers: [shipAnswer(item)],
        })
      );
      await reviews.tick();
      const saved = await jobs.get(root.id);
      const enrollments = await kv.keys('merge.reviews');
      assert.equal(saved.autopilot?.approvedSha, head);
      assert.equal(enrollments.length, 0);
    });
  }
});

it('approves disputed fixes using the correct Git comparison', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true, maxRetries: 3 }));
  const baseCommit = git(source, ['rev-parse', 'HEAD']);
  await mkdir(join(source, 'src'));
  const commits = [];
  for (const value of ['initial', 'changed']) {
    await writeFile(join(source, paths[0]), value);
    git(source, ['add', paths[0]]);
    git(source, ['commit', '-m', value]);
    commits.push(git(source, ['rev-parse', 'HEAD']));
  }
  const [initial, changed] = commits;
  for (const commit of commits) {
    await t.test(commit === changed ? 'changed' : 'unchanged', async () => {
      await using db = await createTestServices();
      const { reviews, settings, queue, jobs } = db.services;
      const root = await setup(db, { convergence: 'converge' }, 'topic', {
        checkout: { commit: initial, baseCommit },
      });
      await settings.update('swarm', { fallbacks: ['claude'] });
      await reviews.tick();
      const original = await finish(db, report(initial, [finding()]), {
        baseCommit: initial,
        model: 'original',
      });
      await reviews.tick();
      await finish(
        db,
        'B1 disputed: the guard rejects the missing input\nChecks: passed',
        { commit, baseCommit: initial }
      );
      await reviews.tick();
      const [child] = await queue.list({ state: 'queued' });
      assert.notEqual(child.provider, original.provider);
      assert.match(child.prompt, new RegExp(`against ${baseCommit}`));
      assert.equal(child.metadata.reviewBase, baseCommit);
      assert.equal(child.metadata.reviewCommit, commit);
      const reviewFiles = await reviewPaths(
        child.metadata.reviewBase,
        child.metadata.reviewCommit,
        async args => git(source, args)
      );
      assert.deepEqual(reviewFiles, paths);
      await finish(
        db,
        `B1 dismissed: checked the guard\n${report(commit, [])}`,
        { baseCommit: commit, reviewFiles }
      );
      await reviews.tick();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'approved');
    });
  }
});

it('keeps triage independent of both the original and the refusing reviewer', async () => {
  await using t = await createTestServices();
  const { root, original } = await startTriage(t);
  const { reviews, queue, jobs } = t.services;
  const refused = await finish(
    t,
    'The provider flagged this output as a possible security risk.'
  );
  assert.notEqual(refused.provider, original.provider);
  await reviews.tick();
  await awaitRetry(t, 15000);
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
  assert.equal(saved.autopilot?.approvedSha, undefined);
  const pending = await queue.list({ state: 'queued' });
  assert.deepEqual(pending, []);
});
