import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { discover } from '../enrollment.mjs';
import { control, readLane } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, filesAt, lab, settle, submitAll } from './queue-lab.mjs';
import { policy, repairs, script } from './repair-lab.mjs';

/** @import {Lab} from './queue-lab.mjs' */

/** @param {Lab} repo - Fixture
 * @param {string} parentId - Work to review again
 * @param {string} verdict - Outcome */
async function reviewAgain(repo, parentId, verdict) {
  const before = repo.hooks.verdict;
  repo.hooks.verdict = async job =>
    job.parentId === parentId ? verdict : before(job);
  await repo.queue.enqueue(
    {
      project: repo.p.id,
      title: 'review',
      prompt: 'review',
      kind: 'review',
      parentId,
      mode: 'ro',
    },
    { by: 'test' }
  );
  await repo.serve();
  repo.hooks.verdict = before;
}
const rejected = 'CHANGES REQUESTED\nBLOCKER: data loss';

/** @param {Lab} repo - Fixture
 * @param {string} state - State the repaired entry has to reach */
const repairIn = (repo, state) => async () => {
  const [repair] = await repairs(repo);
  const entries = await entriesOf(repo);
  return entries.get(repair?.id)?.state === state;
};

/** @param {Lab} repo - Fixture */
async function assertUntouched(repo) {
  const lane = await readLane(repo.ctx, repo.p);
  assert.ok(
    lane.entries.every(e => e.state !== 'landed'),
    JSON.stringify(lane.entries.map(e => [e.state, e.reason]))
  );
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['target']);
}

it('drops a running repair once the original approval is revoked', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.bad)?.state === 'repairing';
  });
  // The agent finishes, but nobody has reviewed the result yet.
  await repo.serve();
  await reviewAgain(repo, ids.bad, rejected);
  await settle(repo);
  await assertUntouched(repo);
});

for (const scenario of ['review', 'round', 'branch']) {
  for (const late of [false, true]) {
    const when = late ? 'right before the push' : 'while its repair waits';
    it(`never lands a repair whose original lost its ${scenario} ${when}`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, policy);
      const { ctx, p, queue, run } = repo;
      script(repo);
      const ids = await submitAll(repo, ['bad']);
      const branch = `vespiary/${ids.bad}`;
      await t.store.run('UPDATE jobs SET branch=? WHERE id=?', [
        branch,
        ids.bad,
      ]);
      const steps = {
        review: () => reviewAgain(repo, ids.bad, rejected),
        round: () =>
          queue.enqueue(
            {
              project: p.id,
              title: 'round',
              prompt: 'x',
              parentId: ids.bad,
              branch: `${branch}-r1`,
            },
            { by: 'test' }
          ),
        branch: () => run('branch', '-f', branch, 'main'),
      };
      const revoke = steps[/** @type {keyof typeof steps} */ (scenario)];
      await settle(repo, repairIn(repo, late ? 'landing' : 'checking'));
      if (late) {
        repo.hooks.authorize = async () => {
          repo.hooks.authorize = undefined;
          await revoke();
        };
        await processProject(ctx, p);
        await assertUntouched(repo);
      } else {
        await revoke();
      }
      for (let i = 0; i < 8; i++) {
        await processProject(ctx, p);
      }
      await assertUntouched(repo);
      const lane = await readLane(ctx, p);
      assert.ok(
        lane.entries.every(e => ['retired', 'superseded'].includes(e.state))
      );
    });
  }
}

it('follows the original approval through repeated repairs', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo, 'useless');
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, async () => {
    const attempts = await repairs(repo);
    return attempts.length === 2;
  });
  script(repo);
  await settle(repo, async () => {
    const [first, second] = await repairs(repo);
    const entries = await entriesOf(repo);
    assert.equal(entries.get(first.id)?.gate?.of, ids.bad);
    return entries.get(second.id)?.state === 'checking';
  });
  const [first, second] = await repairs(repo);
  const entries = await entriesOf(repo);
  assert.deepEqual(entries.get(second.id)?.gate?.chain, [ids.bad, first.id]);
  await reviewAgain(repo, ids.bad, rejected);
  await settle(repo);
  await assertUntouched(repo);
});

for (const revoked of [false, true]) {
  const outcome = revoked ? 'leaves the original out' : 'keeps the original';
  it(`${outcome} when more work continues a repair`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    const { work, commit, submit, review } = repo;
    script(repo);
    const ids = await submitAll(repo, ['bad']);
    await settle(repo, repairIn(repo, 'checking'));
    await repo.serve();
    const [first] = await repairs(repo);
    const head = String(first.metadata.commit);
    await work('fetch', '-q', 'origin');
    await work('switch', '-qC', 'more', head);
    await commit('more', { more: 'more\n' });
    const next = await submit(head, first.id);
    await review(next);
    if (revoked) {
      await reviewAgain(repo, ids.bad, rejected);
    }
    await settle(repo);
    const entries = await entriesOf(repo);
    const entry = entries.get(next.id);
    assert.equal(entry?.state, 'landed', entry?.reason);
    const files = await filesAt(repo, 'main');
    const repaired = revoked ? [] : ['bad', 'fix'];
    assert.deepEqual(files, [...repaired, 'more', 'target']);
  });
}

it('takes work back into the queue once it is approved again', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, repairIn(repo, 'checking'));
  await reviewAgain(repo, ids.bad, rejected);
  await processProject(ctx, p);
  await reviewAgain(repo, ids.bad, 'APPROVED');
  await discover(ctx);
  await settle(repo);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'fix', 'target']);
  const attempts = await repairs(repo);
  assert.equal(attempts.length, 2);
});

it('repairs approved work again if only its repair was revoked', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, repairIn(repo, 'landing'));
  const [first] = await repairs(repo);
  await reviewAgain(repo, first.id, rejected);
  await processProject(ctx, p);
  await assertUntouched(repo);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(first.id)?.supersededBy, ids.bad);
  assert.equal(entries.get(ids.bad)?.gate?.attempts, 1);
  await settle(repo);
  const [, second] = await repairs(repo);
  const later = await entriesOf(repo);
  assert.equal(later.get(second.id)?.state, 'landed');
  assert.equal(later.get(second.id)?.gate?.attempts, 2);
});

it('needs a decision if the grant does not cover the original review', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  script(repo);
  await submitAll(repo, ['bad']);
  await control(ctx, { action: 'revoke', id: p.id }, 'operator', true);
  t.clock.advance(60000);
  await control(ctx, { action: 'grant', id: p.id }, 'operator', true);
  t.clock.advance(1000);
  await settle(repo, repairIn(repo, 'needs decision'));
  await processProject(ctx, p);
  await assertUntouched(repo);
});

it('keeps the age of the original approval', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, staleDays: 1, approvalHours: 168 });
  const { ctx, p } = repo;
  await control(
    ctx,
    { action: 'grant', id: p.id, hours: 168 },
    'operator',
    true
  );
  script(repo);
  await submitAll(repo, ['bad']);
  t.clock.advance(20 * 3600000);
  await settle(repo, repairIn(repo, 'checking'));
  t.clock.advance(5 * 3600000);
  await repo.serve();
  await processProject(ctx, p);
  await processProject(ctx, p);
  await assertUntouched(repo);
});

it('refuses a repair that somebody else adds', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx } = repo;
  script(repo);
  await submitAll(repo, ['bad']);
  /** @type {string} */
  let id = '';
  await settle(repo, async () => {
    const [repair] = await repairs(repo);
    id = repair?.id;
    const review = await repo.jobs.latestReview(String(id));
    return Boolean(review);
  });
  await repo.serve();
  const add = () => control(ctx, { action: 'add', id }, 'agent', false);
  await assert.rejects(add(), /Only the merge queue can add a check repair/);
  await processProject(ctx, repo.p);
  await control(ctx, { action: 'remove', id }, 'operator', true);
  // The owner may bring it back, but it still depends on the original.
  await control(ctx, { action: 'add', id }, 'operator', true);
  const entries = await entriesOf(repo);
  const entry = entries.get(id);
  assert.equal(entry?.author, 'test');
  assert.equal(entry.gate?.chain?.length, 1);
  assert.equal(entry.solo, true);
});

it('settles the issues and the alert of the original once its repair lands', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  const issue = {
    kind: 'issue',
    projectId: repo.p.id,
    number: 12,
    url: 'https://example.org/o/r/issues/12',
    authorized: true,
    title: 'x',
    state: 'open',
  };
  await t.store.run('UPDATE jobs SET issue_links=? WHERE id=?', [
    JSON.stringify({ issues: [issue] }),
    ids.bad,
  ]);
  await settle(repo);
  const [repair] = await repairs(repo);
  const entries = await entriesOf(repo);
  const landed = entries.get(repair.id);
  assert.equal(landed?.state, 'landed');
  const outcomes = await t.services.kv.keys('issue.outcomes');
  assert.deepEqual(outcomes, [
    JSON.stringify([ids.bad, 'landing', landed.candidate]),
  ]);
  const cleared = t
    .eventsOf('alert')
    .filter(e => e.data.resolves === 'review.autopilot')
    .map(e => e.data.jobId);
  assert.deepEqual(cleared, [ids.bad]);
});
