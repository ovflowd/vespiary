/** @import { LeasedJob } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, lab, shown, started, submitAll } from './queue-lab.mjs';

const red = `1-${'a'.repeat(64)}`;
const missing = `127-${'b'.repeat(64)}`;
const policy = { checks: [['npm', 'test']], queueFixOnFailure: true };

/** @import {Lab} from './queue-lab.mjs' */

/** Lease the next worker and let its node disappear.
 * @param {Lab} repo - Fixture
 * @returns {Promise<LeasedJob>}
 */
async function loseWorker({ t, queue }) {
  const job = await queue.lease({ nodeId: 'n_1' });
  assert.ok(job);
  await queue.markRunning(job.id, job.leaseToken, { pid: 1 });
  t.clock.advance(301_000);
  await queue.reclaimExpired();
  return job;
}

/** @param {Lab} repo - Fixture */
async function register({ t }) {
  await t.services.nodes.register({
    id: 'n_1',
    name: 'build-1',
    role: 'satellite',
    address: null,
    version: '0.3.0',
  });
}

it('retries by itself when a node loses its connection, up to a limit', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  await register(repo);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a']);
  for (const attempt of [2, 3]) {
    await processProject(ctx, p);
    await loseWorker(repo);
    await processProject(ctx, p);
    const e = await shown(repo, ids.a);
    assert.equal(e.state, 'waiting', e.reason);
    assert.equal(e.reason, 'build-1 lost its connection. Retrying.');
    assert.deepEqual(e.tries, { used: attempt, limit: 3 });
    t.clock.advance(180_000);
  }
  await processProject(ctx, p);
  await loseWorker(repo);
  await processProject(ctx, p);
  const e = await shown(repo, ids.a);
  assert.equal(e.state, 'failed');
  assert.equal(e.reason, 'build-1 lost its connection');
  assert.equal(e.fix, undefined, 'a fix cannot bring a node back');
  const titles = await started(repo);
  assert.equal(titles.filter(title => title === 'Integrate').length, 3);
});

it('retries checks whose node was lost instead of blaming the work', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, gateRepairAttempts: 2 });
  const { hooks, drain, ctx, p, serve } = repo;
  let crashed = 0;
  hooks.crash = 'build-1 lost its connection';
  hooks.check = async ref => {
    const target = await repo.run('rev-parse', 'main');
    return ref === target || crashed++ ? 'ok' : undefined;
  };
  const ids = await submitAll(repo, ['a']);
  await processProject(ctx, p);
  await serve();
  await processProject(ctx, p);
  await serve();
  await processProject(ctx, p);
  const e = await shown(repo, ids.a);
  assert.equal(e.reason, 'build-1 lost its connection. Retrying.');
  t.clock.advance(60_000);
  const { entry } = await drain(ids.a);
  assert.equal(entry.state, 'landed', entry.reason);
});

for (const batchSize of [1, 2]) {
  it(`asks for the approval after a repeated check, ${batchSize} at a time`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      ...policy,
      approvalMode: 'per-entry',
      batchSize,
    });
    const { hooks, ctx, p, serve } = repo;
    let crashed = 0;
    hooks.crash = 'build-1 lost its connection';
    hooks.check = async () => (crashed++ ? 'ok' : undefined);
    const names = ['a', 'b'].slice(0, batchSize);
    const ids = await submitAll(repo, names);
    const seen = new Set();
    for (let i = 0; i < 12; i++) {
      await processProject(ctx, p);
      const { reason } = await shown(repo, ids.a);
      seen.add(reason);
      await serve();
      t.clock.advance(60_000);
    }
    assert.ok([...seen].some(reason => /lost its connection/.test(reason)));
    for (const id of Object.values(ids)) {
      const e = await shown(repo, id);
      assert.equal(e.state, 'needs decision', e.reason);
      assert.equal(e.reason, undefined);
      assert.doesNotMatch(e.status, /lost its connection|Returned/);
    }
  });
}

for (const [cause, settings, script, reason] of /** @type {const} */ ([
  [
    'a missing tool',
    {},
    { check: missing, problem: 'oxfmt is not installed in the check job' },
    /^Checks could not run\. oxfmt is not installed/,
  ],
  [
    'a check that the target fails',
    { allowBaselineFailures: false },
    { check: red },
    /^The target itself fails checks 1/,
  ],
])) {
  it(`starts no job by itself for ${cause}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      ...policy,
      ...settings,
      gateRepairAttempts: 2,
    });
    const { hooks, drain, ctx, p, serve } = repo;
    hooks.check = async () => script.check;
    hooks.problem = 'problem' in script ? script.problem : undefined;
    const ids = await submitAll(repo, ['a']);
    const { entry } = await drain(ids.a);
    assert.equal(entry.state, 'failed');
    assert.match(String(entry.reason), reason);
    const before = await started(repo);
    for (let i = 0; i < 3; i++) {
      t.clock.advance(180_000);
      await processProject(ctx, p);
      await serve();
    }
    const after = await started(repo);
    assert.deepEqual(after, before);
    assert.equal(before.filter(title => title === 'Check').length, 2);
    const e = await shown(repo, ids.a);
    assert.equal(e.fix, undefined);
    assert.equal(e.needsPerson, true);
    assert.equal(e.work.text, 'Checks failed');
  });

  it(`does not test the members of a batch one by one for ${cause}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      ...policy,
      ...settings,
      batchSize: 3,
      batchWaitSeconds: 0,
    });
    const { hooks, drain } = repo;
    hooks.check = async () => script.check;
    hooks.problem = 'problem' in script ? script.problem : undefined;
    const ids = await submitAll(repo, ['a', 'b', 'c']);
    for (const id of Object.values(ids)) {
      const { entry } = await drain(id);
      assert.equal(entry.state, 'failed');
      assert.match(String(entry.reason), reason);
      const { work } = await shown(repo, id);
      assert.equal(work?.text, 'Checks failed');
    }
    const titles = await started(repo);
    assert.equal(titles.filter(title => title === 'Check').length, 2);
    assert.equal(titles.filter(title => title === 'Integrate').length, 3);
    // Each of them can still be tried again.
    await control(repo.ctx, { action: 'retry', id: ids.b }, 'owner', true);
    const entries = await entriesOf(repo);
    assert.equal(entries.get(ids.b)?.state, 'waiting');
    assert.equal(entries.get(ids.b)?.needsPerson, undefined);
  });
}

it('follows the fix of a failed entry and counts the tries', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, maxRepairAttempts: 2 });
  await register(repo);
  const { hooks, drain, queue } = repo;
  hooks.check = async ref => {
    const files = await repo.run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? red : 'ok';
  };
  const ids = await submitAll(repo, ['a']);
  await drain(ids.a);
  const waiting = await shown(repo, ids.a);
  assert.equal(waiting.work.job, waiting.fix);
  assert.equal(waiting.work.text, 'Fix waiting for a node');
  assert.deepEqual(waiting.tries, { used: 1, limit: 2 });

  await loseWorker(repo);
  const lost = await shown(repo, ids.a);
  assert.equal(lost.work.text, 'Fix waiting for a node');
  assert.equal(lost.work.note, 'build-1 lost its connection. Retrying.');

  t.clock.advance(180_000);
  const job = await queue.lease({ nodeId: 'n_1' });
  assert.equal(job?.id, waiting.fix);
  await queue.markRunning(String(job?.id), String(job?.leaseToken), { pid: 1 });
  const running = await shown(repo, ids.a);
  assert.equal(running.work.text, 'Fix running');
  assert.equal(running.work.since, t.clock.now());
  assert.equal(running.work.note, undefined);

  await queue.fail(String(job?.id), String(job?.leaseToken), {
    error: 'No idea',
    retryable: false,
  });
  const failed = await shown(repo, ids.a);
  assert.equal(failed.work.text, 'Fix failed');
  assert.equal(failed.work.failed, true);
  assert.equal(failed.work.since, undefined);
});

it('stops queuing fixes once the tries are used up', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, maxRepairAttempts: 2 });
  const { hooks, drain, work, commit, submit, review, run } = repo;
  hooks.check = async ref => {
    const files = await run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? red : 'ok';
  };
  const ids = await submitAll(repo, ['a']);
  let id = ids.a;
  for (const used of [1, 2]) {
    await drain(id);
    const e = await shown(repo, id);
    assert.ok(e.fix, `no fix ${used}`);
    assert.deepEqual(e.tries, { used, limit: 2 });
    await t.services.queue.cancel(e.fix, { by: 'test' });
    // Somebody else finished the fix.
    await work('switch', '-qC', `fix-${used}`, 'origin/main');
    await commit(`fix ${used}`, { a: `fix ${used}\n` });
    const base = await run('rev-parse', 'main');
    const next = await submit(base, id);
    await review(next);
    id = next.id;
  }
  await drain(id);
  const last = await shown(repo, id);
  assert.equal(last.fix, undefined);
  assert.deepEqual(last.tries, { used: 2, limit: 2 });
});

for (const [name, failed] of /** @type {const} */ ([
  ['fails', red],
  ['this change cannot run', missing],
])) {
  it(`gives a check that ${name} two fixes, then waits for a person`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    const { hooks, drain, work, commit, submit, review, run } = repo;
    hooks.check = async ref => {
      const files = await run('ls-tree', '--name-only', ref);
      return files.split('\n').includes('a') ? failed : 'ok';
    };
    const ids = await submitAll(repo, ['a']);
    let id = ids.a;
    for (const used of [1, 2]) {
      await drain(id);
      const e = await shown(repo, id);
      assert.ok(e.fix, `no fix ${used}: ${e.reason}`);
      assert.deepEqual(e.tries, { used, limit: 2 }, e.reason);
      await t.services.queue.cancel(e.fix, { by: 'test' });
      await work('switch', '-qC', `fix-${used}`, 'origin/main');
      await commit(`fix ${used}`, { a: `fix ${used}\n` });
      const base = await run('rev-parse', 'main');
      const next = await submit(base, id);
      await review(next);
      id = next.id;
    }
    await drain(id);
    const last = await shown(repo, id);
    assert.equal(last.fix, undefined, last.reason);
    assert.deepEqual(last.tries, { used: 2, limit: 2 });
    // The one message about it names what was tried.
    const [told] = t
      .eventsOf('alert')
      .filter(({ data }) => data.kind === 'merge.failure' && data.jobId === id);
    assert.match(String(told?.data.text), /Fix jobs tried: \S+, \S+/);
  });
}

/** One failed entry whose fix is queued.
 * @param {Lab} repo - Fixture
 * @returns {Promise<{ id: string; fix: string; start: () => Promise<LeasedJob>; }>}
 */
async function failing(repo) {
  const { hooks, drain, queue } = repo;
  hooks.check = async ref => {
    const files = await repo.run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? red : 'ok';
  };
  const { a: id } = await submitAll(repo, ['a']);
  const { entry } = await drain(id);
  const fix = String(entry.fix);
  /**
   * Start the next job in line.
   * @returns {Promise<LeasedJob>}
   */
  const start = async () => {
    const job = await queue.lease({ nodeId: 'n_1' });
    assert.ok(job);
    await queue.markRunning(job.id, job.leaseToken, { pid: 1 });
    return job;
  };
  return { id, fix, start };
}

for (const [end, note, act] of /** @type {const} */ ([
  ['fails', 'Run it again, or retry this entry.', 'fail'],
  ['is cancelled', 'Run it again, or retry this entry.', 'cancel'],
  ['is parked', 'Open it and run it again.', 'park'],
  ['is on hold', 'Open it and run it again.', 'hold'],
  [
    'loses its node each time',
    'build-1 lost its connection. Open it and run it again.',
    'lose',
  ],
])) {
  it(`advises only what the server accepts once a fix ${end}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    await register(repo);
    const { queue, ctx } = repo;
    const { id, fix, start } = await failing(repo);
    if (act === 'cancel') {
      await queue.cancel(fix, { by: 'test' });
    } else if (act === 'hold') {
      await queue.park(fix, { by: 'test' });
    } else {
      let state = 'queued';
      while (state === 'queued') {
        if (act === 'lose') {
          await loseWorker(repo);
        } else {
          const { leaseToken } = await start();
          await queue.fail(fix, leaseToken, {
            error: 'exit 1',
            retryable: act === 'park',
          });
        }
        t.clock.advance(3_600_000);
        ({ state } = await repo.jobs.get(fix));
      }
    }
    const { work } = await shown(repo, id);
    assert.equal(work.job, fix);
    assert.equal(work.note, note);
    const retry = control(ctx, { action: 'retry', id }, 'owner', true);
    if (/retry this entry/.test(note)) {
      await retry;
    } else {
      await assert.rejects(retry, /Superseded by another fix round/);
    }
  });
}

it('follows the later rounds of a fix and their reviews', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  await register(repo);
  const { queue, p } = repo;
  const { id, fix, start } = await failing(repo);
  /** @param {string[]} expected - Job and text of the row */
  const shows = async (...expected) => {
    const { work } = await shown(repo, id);
    assert.deepEqual([work.job, work.text], expected);
  };
  /** @param {Record<string,unknown>} metadata - What the round left */
  const finish = async metadata => {
    const { id: job, leaseToken } = await start();
    await queue.complete(job, leaseToken, { resultSummary: 'Done', metadata });
  };
  /**
   * @param {string} parentId - Finished round
   * @returns {Promise<string>}
   */
  const review = async parentId => {
    const data = { title: 'review', prompt: 'review', kind: 'review' };
    const job = await queue.enqueue(
      /** @type {any} */ ({ ...data, project: p.id, parentId, mode: 'ro' }),
      { by: 'test' }
    );
    return job.id;
  };
  const pushed = { commit: 'c'.repeat(40), commits: 1, pushed: true };
  await finish(pushed);
  await shows(fix, 'Fix finished, needs an approved review');
  const first = await review(fix);
  await shows(first, 'Fix review waiting for a node');
  await finish({ verdict: 'BLOCKER', baseCommit: pushed.commit });
  await shows(fix, 'Fix finished, needs an approved review');

  const { branch } = await repo.jobs.get(fix);
  const next = await queue.enqueue(
    {
      project: p.id,
      title: 'round 2',
      prompt: 'edit',
      parentId: fix,
      branch: String(branch).replace(/-r1$/, '-r2'),
    },
    { by: 'test' }
  );
  await start();
  await shows(next.id, 'Fix running');
  const running = await shown(repo, id);
  assert.equal(running.work.since, t.clock.now());
});

it('says that a fix changed nothing instead of asking for its review', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  await register(repo);
  const { id, fix, start } = await failing(repo);
  const { leaseToken } = await start();
  await repo.queue.complete(fix, leaseToken, {
    resultSummary: 'Nothing to do',
    metadata: { commit: 'c'.repeat(40), commits: 0, pushed: false },
  });
  const { work } = await shown(repo, id);
  assert.equal(work.text, 'Fix made no change');
  assert.equal(work.note, 'Open it and run it again, or remove this entry.');
});
