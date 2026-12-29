import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { nextTarget, restart, reviewTarget } from '../repair-policy.mjs';
import { requeue, TARGET_RETRIES } from '../retry.mjs';
import { lab } from './queue-lab.mjs';
import { workers } from './repair-lab.mjs';

/** @import {Lab} from './queue-lab.mjs' */

const checks = [['npm', 'test']];

/** Two approved commits that each conflict with the target.
 * @param {Lab} repo - Checkout
 * @returns {Promise<string>} Queued work */
async function twoConflicts(repo) {
  const { commit, work, publish, submit, review } = repo;
  const start = await commit('start', {
    'one.mjs': 'one\n',
    'two.mjs': 'two\n',
  });
  await publish('HEAD');
  await commit('work on one', { 'one.mjs': 'work one\n' });
  await commit('work on two', { 'two.mjs': 'work two\n' });
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target renames things', {
    'one.mjs': 'target one\n',
    'two.mjs': 'target two\n',
  });
  await publish('HEAD');
  return item.id;
}

it('resolves conflicting commits one after another on one attempt', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    checks,
    mergeMethod: 'rebase',
    repairModels: ['claude', 'codex'],
    maxRepairAttempts: 1,
  });
  const id = await twoConflicts(repo);
  const { entry } = await repo.drain(id, {
    answers: [['target one\nwork one\n'], ['target two\nwork two\n']],
    verdict: 'APPROVED',
  });
  assert.equal(entry.state, 'landed', entry.reason);
  assert.deepEqual(
    entry.repair?.attempts.map(a => a.status),
    ['accepted', 'proposed']
  );
  const content = await repo.run('show', 'main:two.mjs');
  assert.equal(content, 'target two\nwork two');
  const jobs = await workers(repo);
  const repairs = jobs.filter(job => job.title.startsWith('Conflict repair'));
  assert.equal(repairs.length, 2);
  assert.match(repairs[0].prompt, /"targetChanges":"[^"]*target renames/);
});

it('starts again from the first commit after a refused result', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    checks,
    mergeMethod: 'rebase',
    repairModels: ['claude', 'codex'],
    maxRepairAttempts: 2,
  });
  const id = await twoConflicts(repo);
  const { entry } = await repo.drain(id, {
    answers: [
      ['target one\nwork one\n'],
      ['target two\nwork two\n'],
      ['target one\nwork one\n'],
      ['target two\nwork two\n'],
    ],
    verdict: 'BLOCKER the order is wrong',
  });
  assert.equal(entry.state, 'failed');
  assert.match(String(entry.reason), /attempts exhausted/);
  const jobs = await workers(repo);
  const repairs = jobs.filter(job => job.title.startsWith('Conflict repair'));
  assert.equal(repairs.length, 4);
  assert.match(repairs[2].prompt, /"previousAttempt":"BLOCKER the order/);
  assert.match(repairs[2].prompt, /one\.mjs/);
});

for (const parked of [false, true]) {
  it(`${parked ? 'parks' : 'starts one fix for'} a conflict that repair gave up on`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      checks,
      maxRepairAttempts: 1,
      parkStoppedConflicts: parked,
    });
    const id = await twoConflicts(repo);
    const { entry } = await repo.drain(id);
    assert.equal(entry.state, 'failed', entry.reason);
    await processProject(repo.ctx, repo.p);
    await processProject(repo.ctx, repo.p);
    const [{ entries }] = await lanes(repo.ctx);
    const found = entries.find(e => e.id === id);
    if (parked) {
      assert.equal(found?.fix, undefined, found?.reason);
      return;
    }
    const fix = await repo.jobs.get(String(found?.fix));
    assert.equal(fix.metadata.queueRepair, true);
    assert.equal(fix.metadata.mergeFix, id);
    assert.equal(fix.baseRef, 'main');
    assert.match(
      fix.prompt,
      /The approved change is [0-9a-f]{40}\.\.[0-9a-f]{40}/
    );
    const all = await workers(repo);
    assert.equal(all.filter(job => job.metadata.queueRepair).length, 1);
  });
}

/** @param {[string,string][]} rows - Model and status
 * @param {string[]} models - Ladder
 * @returns {Parameters<typeof nextTarget>[0]} A repair with those attempts */
const tried = (rows, models = ['a', 'b', 'c']) => ({
  models,
  policy: '',
  stage: '',
  report: { files: [], intent: '', hunks: [] },
  attempts: rows.map(([target, status]) => ({
    target,
    status,
    id: '',
    tokens: 0,
    duration: 0,
  })),
});

it('spends attempts only on answers that were judged', () => {
  assert.equal(nextTarget(tried([]), 4), 'a');
  assert.equal(nextTarget(tried([['a', 'unavailable']]), 4), 'b');
  assert.equal(nextTarget(tried([['a', 'accepted']]), 1), 'a');
  assert.equal(nextTarget(tried([['a', 'invalid']]), 4), 'b');
  assert.equal(nextTarget(tried([['a', 'invalid']]), 2), 'c');
  assert.equal(nextTarget(tried([['a', 'invalid']]), 1), undefined);
  const last = tried(
    [
      ['a', 'invalid'],
      ['a', 'rejected'],
    ],
    ['a']
  );
  assert.equal(nextTarget(last, 3), 'a');
  assert.equal(nextTarget(tried([['a', 'unavailable']], ['a']), 4), undefined);
});

it('keeps a refused writer out of the next result only', () => {
  const repair = tried(
    [
      ['claude:opus', 'accepted'],
      ['claude:opus', 'proposed'],
    ],
    ['claude:opus', 'codex:gpt-6.3-astra']
  );
  repair.prefix = ['one'];
  repair.first = [];
  restart(repair);
  assert.equal(repair.prefix, undefined);
  assert.deepEqual(
    repair.attempts.map(a => a.status),
    ['discarded', 'rejected']
  );
  repair.attempts.push({
    ...repair.attempts[0],
    target: 'codex:gpt-6.3-astra',
    status: 'proposed',
    effective: 'codex:gpt-6.3-astra',
    reported: 'gpt-6.3-astra',
  });
  repair.prefix = ['two'];
  // The refused writer is free to review what another model wrote.
  assert.equal(reviewTarget(repair), 'claude:opus');
});

it('gives work under a moving target more tries than a changing candidate', () => {
  const policy = /** @type {Parameters<typeof requeue>[1]} */ (
    /** @type {unknown} */ ({ requeueOnMovedBase: true, maxRetries: 1 })
  );
  for (const [candidate, limit] of /** @type {const} */ ([
    [false, TARGET_RETRIES],
    [true, 1],
  ])) {
    const lane = /** @type {Parameters<typeof requeue>[0]['lane']} */ (
      /** @type {unknown} */ ({
        entries: [{ id: 'j', state: 'checking', priority: 0, depends: [] }],
      })
    );
    const again = () => {
      const work = /** @type {Parameters<typeof requeue>[0]} */ (
        /** @type {unknown} */ ({ lane, entry: lane.entries[0] })
      );
      requeue(work, policy, 0, candidate);
    };
    for (let i = 0; i < limit; i++) {
      again();
    }
    assert.throws(again, /repeatedly|moved outside/);
  }
});

it('rejects one-sided answers before replay and tells the next writer which hunk failed', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    checks,
    repairModels: ['claude', 'codex'],
    maxRepairAttempts: 3,
  });
  const id = await twoConflicts(repo);
  const both = ['target one\nwork one\n', 'target two\nwork two\n'];
  const { entry } = await repo.drain(id, {
    verdict: 'APPROVED',
    answers: [['target one\n', both[1]], [both[0], 'work two\n'], both],
  });
  assert.equal(entry.state, 'landed', entry.reason);
  const jobs = await workers(repo);
  const writers = jobs.filter(job => job.title.startsWith('Conflict repair'));
  assert.match(writers[1].prompt, /Hunk 1: Repair dropped reviewed work/);
  assert.match(writers[2].prompt, /Hunk 2: Repair dropped the target change/);
  assert.equal(jobs.filter(job => job.metadata.answers).length, 1);
});

it('applies conflict parking before the generic fix fallback', async t => {
  for (const failure of ['modify/delete', 'unreviewed keep parent']) {
    for (const parkStoppedConflicts of [false, true]) {
      await t.test(
        `${failure}, parkStoppedConflicts=${parkStoppedConflicts}`,
        async () => {
          await using db = await createTestServices();
          const keep = failure === 'unreviewed keep parent';
          const repo = await lab(db, {
            checks,
            mergeMethod: keep ? 'keep' : 'rebase',
            parkStoppedConflicts,
            queueFixOnFailure: true,
          });
          const start = await repo.commit('start', { file: 'before\n' });
          await repo.publish('HEAD');
          let reviewedBase = start;
          if (keep) {
            reviewedBase = await repo.commit('unreviewed', {
              parent: 'unreviewed\n',
            });
          }
          await repo.commit('work', { file: 'approved\n' });
          const item = await repo.submit(reviewedBase);
          await repo.review(item);
          await repo.work('switch', '-qC', 'target', start);
          if (!keep) {
            await repo.work('rm', 'file');
          }
          const tip = await repo.commit('target', { other: 'target\n' });
          await repo.publish('HEAD');
          const { entry } = await repo.drain(item.id);
          assert.equal(entry.state, 'failed');
          assert.match(
            String(entry.reason),
            keep
              ? /outside the reviewed range/
              : /Unsupported deletion or mode conflict.*file/
          );
          assert.equal(entry.integration, undefined);
          assert.equal(Boolean(entry.fix), !parkStoppedConflicts, entry.reason);
          const main = await repo.run('rev-parse', 'main');
          assert.equal(main, tip);
        }
      );
    }
  }
});
