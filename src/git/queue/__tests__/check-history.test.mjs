/** @import { Entry } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { saveOutcome } from '../audit.mjs';
import { countTarget } from '../check-jobs.mjs';
import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { entriesOf, filesAt, lab, settle, submitAll } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

const checks = [['npm', 'test']];
const red = `1-${'b'.repeat(64)}`;

/** A queue whose check fails on commits that hold a file.
 * @param {TestServices} t - Scratch home
 * @param {object} [policy] - Queue settings
 * @param {string} [bad] - The file
 * @returns {Promise<{repo:Awaited<ReturnType<typeof lab>>,counted:()=>Promise<(string|null)[][]>}>}
 * The queue, and what its history counts */
async function scripted(t, policy, bad) {
  const repo = await lab(t, { checks, ...policy });
  repo.hooks.check = async ref => {
    const files = await filesAt(repo, ref);
    const fails = bad !== undefined && files.includes(bad);
    repo.hooks.checkRuns = [
      {
        command: '["npm","test"]',
        index: 0,
        code: Number(fails),
        reason: 'exit',
        durationMs: 5000,
      },
    ];
    return fails ? red : 'ok';
  };
  const { runsOf, summary } = t.services.checkHistory;
  return {
    repo,
    counted: async () => {
      const [item] = await summary(repo.p.id);
      if (!item) {
        return [];
      }
      const runs = await runsOf(repo.p.id, item.item);
      return runs.map(run => [run.sha, run.result]);
    },
  };
}

for (const driver of DRIVERS) {
  it(`counts the check of the commit that landed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, counted } = await scripted(t);
    const ids = await submitAll(repo, ['a']);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      const before = await counted();
      const { state } = /** @type {Entry} */ (entries.get(ids.a));
      assert.ok(state === 'landed' || before.length === 0, state);
      return state === 'landed';
    });
    const tip = await repo.run('rev-parse', 'main');
    const runs = await counted();
    assert.deepEqual(runs, [[tip, 'passed']]);
  });

  it(`counts one check of a whole batch (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const policy = { batchSize: 3, batchWaitSeconds: 0 };
    const { repo, counted } = await scripted(t, policy);
    await submitAll(repo, ['a', 'b', 'c']);
    await settle(repo);
    const tip = await repo.run('rev-parse', 'main');
    const runs = await counted();
    assert.deepEqual(runs, [[tip, 'passed']]);
  });

  it(`only the member that broke a batch counts as stopped (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const policy = { batchSize: 3, batchWaitSeconds: 0 };
    const { repo } = await scripted(t, policy, 'b');
    const ids = await submitAll(repo, ['a', 'b', 'c']);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return ['a', 'b', 'c'].every(name =>
        ['landed', 'failed'].includes(String(entries.get(ids[name])?.state))
      );
    });
    const failed = await t.store.all(
      "SELECT DISTINCT sha FROM check_history WHERE landed=0 AND result='failed'"
    );
    assert.ok(failed.length > 1, 'the batch was red before its member');
    const [step] = await t.services.checkHistory.overview(repo.p);
    assert.equal(step.stopped, 1);
    assert.deepEqual(
      step.changes.map(change => change.jobId),
      [ids.b]
    );
  });

  it(`counts the target, not the change that failed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo, counted } = await scripted(t, {}, 'a');
    const ids = await submitAll(repo, ['a']);
    const target = await repo.run('rev-parse', 'main');
    const { entry } = await repo.drain(ids.a);
    assert.equal(entry.state, 'failed');
    const runs = await counted();
    assert.deepEqual(runs, [[target, 'passed']]);
    const rows = await t.store.all(
      'SELECT sha,result FROM check_history WHERE landed=0'
    );
    assert.deepEqual(
      rows.map(row => ({ ...row })),
      [{ sha: entry.candidate, result: 'failed' }]
    );
  });
}

it('a target that is only the work below does not count', async () => {
  await using t = await createTestServices();
  const { repo, counted } = await scripted(t, {}, 'a');
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a']);
  const { entry } = await repo.drain(ids.a);
  await t.store.run('DELETE FROM check_history');
  const lane = await readLane(ctx, p);
  for (const other of [
    { stackedOn: 'work-below' },
    { checkedHead: undefined },
    { checkedBase: entry.head },
    { checks: entry.checks?.slice(0, 1) },
    { checks: ['gone', 'gone'] },
  ]) {
    await countTarget(ctx, lane, { ...entry, ...other });
  }
  const none = await counted();
  assert.deepEqual(none, []);
  await countTarget(ctx, lane, entry);
  const runs = await counted();
  assert.deepEqual(runs, [[entry.base, 'passed']]);
});

it('counts the target once, however long a batch waits for GitHub', async () => {
  await using t = await createTestServices();
  const { repo, counted } = await scripted(t, {
    batchSize: 3,
    batchWaitSeconds: 0,
    waitForRequiredCI: true,
    pauseOnRedBase: true,
  });
  let ready = false;
  repo.hooks.required = async () => ready;
  await submitAll(repo, ['a', 'b']);
  const target = await repo.run('rev-parse', 'main');
  const count = mock.method(t.services.checkHistory, 'countLanded');
  for (let i = 0; i < 15; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve();
  }
  assert.equal(count.mock.callCount(), 0, 'it still waits');
  ready = true;
  await settle(repo);
  const tip = await repo.run('rev-parse', 'main');
  assert.notEqual(tip, target);
  const runs = await counted();
  assert.deepEqual(new Set(runs.map(([ref]) => ref)), new Set([target, tip]));
  assert.equal(runs.length, 2);
  // Once for the target, and once for each check of the landed work.
  assert.equal(count.mock.callCount(), 3);
});

it('counts the target once, however long work outside a batch waits', async () => {
  await using t = await createTestServices();
  const { repo, counted } = await scripted(t, {
    waitForRequiredCI: true,
    pauseOnRedBase: true,
  });
  repo.hooks.required = async () => false;
  await submitAll(repo, ['a']);
  const target = await repo.run('rev-parse', 'main');
  const count = mock.method(t.services.checkHistory, 'countLanded');
  for (let i = 0; i < 15; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve();
  }
  const runs = await counted();
  assert.deepEqual(runs, [[target, 'passed']]);
  assert.equal(count.mock.callCount(), 1);
});

it('a commit that failed, was retried and landed is a flake', async () => {
  await using t = await createTestServices();
  const lint = ['npm', 'run', 'lint'];
  const { repo } = await scripted(t, { checks: [...checks, lint] });
  const start = await repo.run('rev-parse', 'main');
  /** @param {number} own - How the first check of the change ends */
  const ends = own => {
    repo.hooks.check = async ref => {
      const code = ref === start ? 0 : own;
      repo.hooks.checkRuns = [code, 0].map((ended, index) => ({
        command: 'npm',
        index,
        code: ended,
        reason: 'exit',
        durationMs: 5000,
      }));
      return [code ? red : 'ok', 'ok'];
    };
  };
  ends(1);
  const { ctx, commit, review, submit, work } = repo;
  // On top of the target, so what lands is the reviewed commit itself.
  await work('fetch', '-q', 'origin');
  await work('switch', '-qC', 'a', start);
  await commit('a\n\nVespiary-Job: a', { a: 'a\n' });
  const item = await submit(start);
  await review(item);
  const { entry } = await repo.drain(item.id);
  assert.equal(entry.state, 'failed');
  assert.equal(entry.candidate, item.head);

  ends(0);
  await control(ctx, { action: 'retry', id: item.id }, 'owner', true);
  const { entry: again } = await repo.drain(item.id);
  assert.equal(again.state, 'landed', again.reason);
  const items = await t.services.checkHistory.summary(repo.p.id);
  const own = await Promise.all(
    items.map(async ({ item: id, name, flaky }) => {
      const runs = await t.services.checkHistory.runsOf(repo.p.id, id);
      const here = runs.filter(one => one.sha === item.head);
      return [name, flaky, here.map(one => one.result).toSorted()];
    })
  );
  assert.deepEqual(own.toSorted(), [
    ['npm run lint', 0, ['passed', 'passed']],
    ['npm test', 1, ['failed', 'passed']],
  ]);
});

it('a check that ran out of memory stays known after a retry', async () => {
  await using t = await createTestServices();
  const { repo, counted } = await scripted(t);
  const { ctx, commit, review, run, submit, work } = repo;
  const start = await run('rev-parse', 'main');
  await work('fetch', '-q', 'origin');
  await work('switch', '-qC', 'a', start);
  await commit('a\n\nVespiary-Job: a', { a: 'a\n' });
  const item = await submit(start);
  await review(item);
  repo.hooks.end = job =>
    job.title.startsWith('Check')
      ? { kind: 'memory', error: 'ran out of memory' }
      : undefined;
  const { entry } = await repo.drain(item.id);
  assert.equal(entry.state, 'failed');
  const none = await t.services.checkHistory.summary(repo.p.id);
  assert.deepEqual(none, []);
  repo.hooks.end = undefined;
  await control(ctx, { action: 'retry', id: item.id }, 'owner', true);
  const { entry: again } = await repo.drain(item.id);
  assert.equal(again.state, 'landed', again.reason);
  const [step] = await t.services.checkHistory.summary(repo.p.id);
  assert.equal(step.unclear, 1);
  const runs = await counted();
  assert.deepEqual(runs, [[item.head, 'passed']]);
});

for (const driver of DRIVERS) {
  it(`a check that the queue takes back leaves nothing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { repo } = await scripted(t);
    const { ctx, p, queue } = repo;
    const ids = await submitAll(repo, ['a']);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return Boolean(entries.get(ids.a)?.checks?.length);
    });
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job?.metadata.checks);
    await queue.markRunning(job.id, job.leaseToken);
    await control(ctx, { action: 'remove', id: ids.a }, 'owner', true);
    await processProject(ctx, p);
    const { state } = await t.services.jobs.get(job.id);
    assert.equal(state, 'cancelled');
    await assert.rejects(
      queue.fail(job.id, job.leaseToken, { error: 'cancelled' })
    );
    const rows = await t.store.all('SELECT * FROM check_history');
    assert.deepEqual(rows, []);
  });
}

it('an outcome that says "not landed" counts nothing', async () => {
  await using t = await createTestServices();
  const { repo, counted } = await scripted(t);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    const [id] = entries.get(ids.a)?.checks ?? [];
    if (!id) {
      return false;
    }
    const job = await t.services.jobs.get(id);
    return job.state === 'succeeded';
  });
  const lane = await readLane(ctx, p);
  const next = structuredClone(lane);
  next.entries[0].reason = 'unclear';
  await saveOutcome(ctx, lane, next, {
    entries: [{ ...lane.entries[0], state: 'unknown: verify' }],
    outcome: 'not-landed',
  });
  const runs = await counted();
  assert.deepEqual(runs, []);
});

it('a history that cannot be written stops no landing', async () => {
  await using t = await createTestServices();
  const { repo } = await scripted(t);
  const ids = await submitAll(repo, ['a']);
  await t.store.exec('DROP TABLE check_history');
  await settle(repo);
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.state, 'landed');
});
