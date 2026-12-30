import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { discover } from '../enrollment.mjs';
import { startRepair } from '../gate-repair.mjs';
import { policyFor } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';
import { entriesOf, filesAt, lab, settle, submitAll } from './queue-lab.mjs';
import { approveReplacement, policy, repairs, script } from './repair-lab.mjs';

/** @import { Entry } from '../types.d.ts' */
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
 * @param {string} state - State the repaired entry has to reach
 * @returns {() => Promise<boolean>}
 */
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

/** Review more work on top of a repair.
 * @param {Lab} repo - Fixture
 * @param {'target'|'repair'} [start] - Where its review starts. An executor merges the target first and starts there
 * @returns {Promise<string>} Its queue entry */
async function continueRepair(repo, start = 'target') {
  const { work, commit, submit, review } = repo;
  const [first] = await repairs(repo);
  let base = String(first.metadata.commit);
  await work('fetch', '-q', 'origin');
  await work('switch', '-qC', 'more', base);
  if (start === 'target') {
    await work('merge', '-q', '--no-edit', 'origin/main');
    base = await work('rev-parse', 'origin/main');
  }
  await commit('more', { more: 'more\n' });
  const next = await submit(base, first.id);
  await review(next);
  return next.id;
}

/** Another round of the original, whose approval replaces that of its repair.
 * @param {Lab} repo - Fixture
 * @param {string} parentId - Original work
 * @param {string} [merged] - Commit the round merges first
 * @returns {Promise<string>} Its queue entry */
async function continueOriginal(repo, parentId, merged) {
  const { work, commit, submit, review } = repo;
  await work('fetch', '-q', 'origin');
  await work('switch', '-qC', 'round', 'bad');
  await work('merge', '-q', '--no-edit', 'origin/main');
  if (merged) {
    await work('merge', '-q', '--no-edit', merged);
  }
  await commit('round', { fix: 'fixed by the author\n' });
  const base = await work('rev-parse', 'origin/main');
  const next = await submit(base, parentId);
  await review(next);
  return next.id;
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

for (const [start, revoked] of /** @type {const} */ ([
  ['target', false],
  ['target', true],
  ['repair', false],
  ['repair', true],
])) {
  // A review from the target covers the original too, whatever became of it.
  const lost = revoked && start === 'repair';
  const outcome = lost ? 'leaves the original out' : 'keeps the original';
  it(`${outcome} when more work continues a repair (from the ${start}, ${revoked ? 'revoked' : 'approved'})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    script(repo);
    const ids = await submitAll(repo, ['bad']);
    await settle(repo, repairIn(repo, 'checking'));
    await repo.serve();
    const id = await continueRepair(repo, start);
    if (revoked) {
      await reviewAgain(repo, ids.bad, rejected);
    }
    if (revoked) {
      await approveReplacement(repo);
    }
    await settle(repo);
    const entries = await entriesOf(repo);
    const entry = entries.get(id);
    assert.equal(entry?.state, 'landed', entry?.reason);
    const files = await filesAt(repo, 'main');
    const repaired = lost ? [] : ['bad', 'fix'];
    assert.deepEqual(files, [...repaired, 'more', 'target']);
  });
}

for (const cause of ['the policy', 'the grant']) {
  it(`carries a decision that ${cause} requires into work that continues a repair`, async () => {
    await using t = await createTestServices();
    const strict = cause === 'the policy';
    const repo = await lab(t, { ...policy, autoLandAfterRepair: !strict });
    const { ctx, p, run } = repo;
    script(repo);
    await submitAll(repo, ['bad']);
    if (!strict) {
      // This grant starts after the review of the original.
      await control(ctx, { action: 'revoke', id: p.id }, 'operator', true);
      t.clock.advance(60000);
      await control(
        ctx,
        { action: 'grant', id: p.id },
        'person:operator',
        true
      );
      t.clock.advance(1000);
    }
    await settle(repo, repairIn(repo, 'needs decision'));
    const id = await continueRepair(repo);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return entries.get(id)?.state === 'needs decision';
    });
    await processProject(ctx, p);
    await assertUntouched(repo);
    const entries = await entriesOf(repo);
    const { candidate, base } = entries.get(id) ?? {};
    const decision = { id, candidate, expected: base };
    await control(
      ctx,
      { action: 'approve', ...decision },
      'person:operator',
      true
    );
    await settle(repo);
    const files = await filesAt(repo, 'main');
    assert.deepEqual(files, ['bad', 'fix', 'more', 'target']);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, candidate);
  });
}

it('pushes no continued repair once autoland after a repair is turned off', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  script(repo);
  await submitAll(repo, ['bad']);
  await settle(repo, repairIn(repo, 'checking'));
  await repo.serve();
  const id = await continueRepair(repo);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(id)?.state === 'landing';
  });
  const { land } = /** @type {any} */ (p.providerOverrides);
  await t.services.projects.update(p.id, {
    providerOverrides: { land: { ...land, autoLandAfterRepair: false } },
  });
  await processProject(ctx, p);
  await assertUntouched(repo);
  // The pass that found the change pushed nothing. The next one starts over.
  const fresh = await t.services.projects.get(p.id);
  await processProject(ctx, fresh);
  await assertUntouched(repo);
  const after = await readLane(ctx, fresh);
  assert.equal(after.grant, undefined);
  const entries = await entriesOf(repo);
  assert.match(String(entries.get(id)?.history), /settings changed/);
});

it('lands the approved change that a repair and its Queue fix continue', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, conflicts: false });
  const { ctx, work, commit, publish, review, run } = repo;
  script(repo);
  const { repair } = repo.hooks;
  repo.hooks.repair = async job => {
    await repair?.(job);
    await writeFile(join(repo.root, 'shared'), 'repair\n');
  };
  const start = await commit('start', { shared: 'start\n' });
  await publish('HEAD');
  await submitAll(repo, ['bad']);
  await settle(repo, repairIn(repo, 'checking'));
  // The target changes the same line as the repair before that can land.
  await work('switch', '-qf', 'target');
  await commit('later', { shared: 'target\n' });
  await publish('HEAD');
  await settle(repo, async () => {
    // The queue waits a little before it builds on the new target.
    t.clock.advance(10000);
    return false;
  });
  const [first] = await repairs(repo);
  const parked = await entriesOf(repo);
  assert.match(String(parked.get(first.id)?.reason), /conflict .* in shared/);

  await control(ctx, { action: 'fix', id: first.id }, 'owner', true);
  const entries = await entriesOf(repo);
  const fix = await repo.jobs.get(String(entries.get(first.id)?.fix));
  assert.equal(fix.baseRef, 'main');
  const tip = await run('rev-parse', 'main');
  await work('fetch', '-q', 'origin');
  await work('switch', '-qfC', 'fixed', String(fix.metadata.fixCommit));
  await work('merge', '-q', '--no-edit', '-X', 'ours', 'origin/main');
  const head = await commit('resolve', { shared: 'both\n' });
  await work('push', '-q', 'origin', `HEAD:refs/heads/${fix.branch}`);
  const leased = await repo.queue.lease({ nodeId: 'node' });
  assert.equal(leased?.id, fix.id);
  await repo.queue.complete(fix.id, leased.leaseToken, {
    resultSummary: 'Done',
    metadata: {
      mergeSource: first.metadata.mergeSource,
      commit: head,
      baseCommit: tip,
      pushed: true,
      mergeBranch: fix.branch,
      reportedModel: 'gpt-5.4',
      reportedModels: ['gpt-5.4'],
    },
  });
  // A grant takes a queue fix only if another model is seen to review it.
  await review({ id: fix.id, head }, 'APPROVED', 'gpt-5.4-mini');
  await settle(repo);
  const landed = await entriesOf(repo);
  assert.equal(landed.get(fix.id)?.state, 'landed', landed.get(fix.id)?.reason);
  const files = await run('diff', '--name-only', start, 'main');
  assert.deepEqual(files.split('\n'), ['bad', 'fix', 'shared', 'target']);
});

for (const merged of [false, true]) {
  it(`asks about another round of the original only if it holds the repair (${merged ? 'merged' : 'without it'})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...policy, autoLandAfterRepair: false });
    script(repo);
    const ids = await submitAll(repo, ['bad']);
    await settle(repo, repairIn(repo, 'needs decision'));
    const [first] = await repairs(repo);
    const commit = String(first.metadata.commit);
    const id = await continueOriginal(
      repo,
      ids.bad,
      merged ? commit : undefined
    );
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return ['needs decision', 'landed'].includes(
        String(entries.get(id)?.state)
      );
    });
    await processProject(repo.ctx, repo.p);
    if (merged) {
      await assertUntouched(repo);
      return;
    }
    await settle(repo);
    const files = await filesAt(repo, 'main');
    assert.deepEqual(files, ['bad', 'fix', 'target']);
  });
}

it('needs a decision if the grant does not cover earlier work in the same range', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { ctx, p, work, commit, submit, review } = repo;
  const ids = await submitAll(repo, ['first']);
  await control(ctx, { action: 'revoke', id: p.id }, 'operator', true);
  t.clock.advance(60000);
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  t.clock.advance(1000);
  await work('switch', '-q', 'first');
  const head = await work('rev-parse', 'HEAD');
  await commit('more', { more: 'more\n' });
  const next = await submit(head, ids.first);
  await review(next);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(next.id)?.state === 'needs decision';
  });
  await processProject(ctx, p);
  await assertUntouched(repo);
});

it('returns the original work for approval after a repair review', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, autoLandAfterRepair: false });
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, repairIn(repo, 'needs decision'));
  const [first] = await repairs(repo);
  await reviewAgain(repo, first.id, rejected);
  repo.hooks.check = async () => 'ok';
  await approveReplacement(repo);
  await settle(repo);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.bad)?.state, 'landed');
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'target']);
});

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
  await approveReplacement(repo);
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
  await approveReplacement(repo);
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
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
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
    'person:operator',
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
  const { tasks } = await t.services.issues.tasks({ scope: null });
  assert.deepEqual(
    tasks.map(task => [task.state, task.landed, task.jobs.map(job => job.id)]),
    [['finished', true, [ids.bad]]]
  );
});

for (const explicit of [false, true]) {
  it(`uses check repair fallback only for inherited targets (explicit ${explicit})`, async () => {
    await using t = await createTestServices();
    const { ctx, p: original, work, head } = await enrollment(t, false);
    const { projects, settings, jobs } = t.services;
    const p = await projects.update(original.id, {
      providerOverrides: {
        mergeQueue: { enabled: true },
        ...(explicit && { review: { fix: { provider: 'codex' } } }),
      },
    });
    await settings.update('swarm', { fallbacks: ['grok'] });
    await settings.update('providers', { codex: { enabled: false } });
    const lane = await readLane(ctx, p);
    const effective = await policyFor(ctx, p);
    /** @type {Entry} */
    const entry = {
      id: work.id,
      state: 'checking',
      reviewedAt: t.clock.now(),
      review: 'review',
      priority: 0,
      depends: [],
      head,
      base: 'b'.repeat(40),
      candidate: 'c'.repeat(40),
      checks: ['check'],
    };
    const dispatch = () =>
      startRepair({ ctx, p, lane, policy: effective }, entry, 'failed');
    if (explicit) {
      await assert.rejects(dispatch(), /Codex is disabled/);
    } else {
      await dispatch();
      assert.ok(entry.gate?.job);
      const repair = await jobs.get(entry.gate.job);
      assert.equal(repair.provider, 'grok');
    }
  });
}
