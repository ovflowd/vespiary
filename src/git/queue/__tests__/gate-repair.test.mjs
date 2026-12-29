import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { entriesOf, filesAt, lab, settle, submitAll } from './queue-lab.mjs';
import {
  approveReplacement,
  failed,
  policy,
  repairs,
  script,
  workers,
} from './repair-lab.mjs';

for (const mergeMethod of ['squash', 'rebase', 'keep']) {
  it(`lands a reviewed repair as the approved commit while other work goes on (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...policy, mergeMethod });
    script(repo);
    /** @type {string[]} */
    const reviewed = [];
    repo.hooks.verdict = async job => {
      if (job.createdBy === 'merge-queue') {
        reviewed.push(String(job.metadata.reviewCommit));
        assert.match(job.prompt, /review the whole diff/);
        assert.match(job.prompt, /weakened, skipped or deleted/);
      }
      return 'APPROVED';
    };
    const ids = await submitAll(repo, ['bad', 'other']);
    await settle(repo);
    const entries = await entriesOf(repo);
    assert.equal(entries.get(ids.bad)?.state, 'superseded');
    const [repair] = await repairs(repo);
    const entry = entries.get(repair.id);
    assert.equal(entry?.state, 'landed', entry?.reason);
    assert.equal(entries.get(ids.bad)?.supersededBy, repair.id);
    assert.deepEqual(reviewed, [entry?.head]);
    // The other entry did not wait for the agent.
    const order = await repo.run(
      'log',
      '--first-parent',
      '--reverse',
      '--format=%s',
      'main'
    );
    assert.deepEqual(order.split('\n').slice(-2), ['other', 'bad']);
    const files = await filesAt(repo, 'main');
    assert.deepEqual(files, ['bad', 'fix', 'other', 'target']);
    // The failing candidate never enters the history. One commit has the
    // approved change, its repair and the trailer of the original job.
    const log = await repo.run(
      'log',
      '--no-merges',
      '--format=%s %(trailers:key=Vespiary-Job,valueonly)',
      '--name-only',
      'main',
      '--',
      'bad',
      'fix'
    );
    assert.deepEqual(log.split('\n').filter(Boolean), [
      'bad bad',
      'bad',
      'fix',
    ]);
    const audits = await t.services.audit.list({ action: 'merge.landed' });
    const landed = audits.find(row => row.target === repair.id);
    assert.equal(landed?.data.repairOf, ids.bad);
  });
}

it('lands the exact reviewed commit if the target did not move', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo);
  await submitAll(repo, ['bad']);
  await settle(repo);
  const [repair] = await repairs(repo);
  const tip = await repo.run('rev-parse', 'main');
  assert.equal(tip, repair.metadata.commit);
  const review = await repo.jobs.latestReview(repair.id);
  assert.equal(review?.metadata.reviewedSha, tip);
});

it('stops after the allowed attempts with complete checks for each of them', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo, 'useless');
  // The queue has its own limits, even if agents may not spawn anything.
  await t.services.settings.update('swarm', { spawn: { maxPerJob: 0 } });
  let edits = 0;
  repo.hooks.repair = async () => {
    await writeFile(join(repo.root, 'useless'), `${edits++}\n`);
  };
  const ids = await submitAll(repo, ['bad']);
  await settle(repo);
  const attempts = await repairs(repo);
  assert.equal(attempts.length, 2);
  const entries = await entriesOf(repo);
  const last = entries.get(attempts[1].id);
  assert.equal(last?.state, 'failed');
  assert.match(String(last.reason), /New failures in checks 1/);
  assert.equal(last.gate?.attempts, 2);
  assert.equal(last.gate?.of, ids.bad);
  const all = await workers(repo);
  const checks = all.filter(job => job.title.startsWith('Check '));
  assert.equal(checks.length, 6);
  assert.ok(checks.every(job => job.state === 'succeeded'));
  const requests = await t.services.requests.listOpen();
  assert.deepEqual(requests, []);
  const alerts = t.eventsOf('alert').map(e => e.data.kind);
  assert.ok(alerts.includes('merge.failure'));
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['target']);
  // The queue's own jobs do not use up what agents may spawn.
  await t.services.settings.update('swarm', { spawn: { maxPerJob: 1 } });
  const child = await t.services.queue.enqueue(
    { project: repo.p.id, title: 'child', prompt: 'x', parent: ids.bad },
    { by: 'agent' }
  );
  assert.ok(child.id);
  await assert.rejects(
    t.services.queue.enqueue(
      { project: repo.p.id, title: 'child', prompt: 'x', parent: ids.bad },
      { by: 'agent' }
    ),
    /Spawn budget exceeded/
  );
});

it('starts over from the approved change after a rejected repair', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo);
  let round = 0;
  repo.hooks.repair = async () => {
    const extra = round ? {} : { cheat: 'skip the test\n' };
    for (const [path, text] of Object.entries({ fix: 'x\n', ...extra })) {
      await writeFile(join(repo.root, path), text);
    }
  };
  repo.hooks.verdict = async job =>
    job.createdBy === 'merge-queue' && !round++
      ? 'CHANGES REQUESTED\nBLOCKER: a test was skipped'
      : 'APPROVED';
  await submitAll(repo, ['bad']);
  await approveReplacement(repo);
  await settle(repo);
  const [first, second] = await repairs(repo);
  assert.equal(first.baseRef, second.baseRef);
  assert.match(second.prompt, /a test was skipped/);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'fix', 'target']);
  const log = await repo.history();
  assert.doesNotMatch(log, /skip the test/);
});

it('asks for another review if the reviewer gave no verdict', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, gateRepairAttempts: 1 });
  script(repo);
  let round = 0;
  repo.hooks.verdict = async job =>
    job.createdBy === 'merge-queue' && !round++
      ? 'I could not open the checkout'
      : 'APPROVED';
  await submitAll(repo, ['bad']);
  await settle(repo);
  const attempts = await repairs(repo);
  assert.equal(attempts.length, 1);
  assert.equal(round, 2);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'fix', 'target']);
});

it('replaces a repair reviewer that crashed', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, gateRepairAttempts: 1 });
  script(repo);
  let round = 0;
  repo.hooks.verdict = async job =>
    job.createdBy === 'merge-queue' && !round++ ? undefined : 'APPROVED';
  await submitAll(repo, ['bad']);
  await settle(repo);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'fix', 'target']);
  const all = await workers(repo);
  assert.equal(all.filter(job => job.metadata.repairFrom).length, 1);
  assert.deepEqual(
    all.filter(job => job.kind === 'review').map(job => job.state),
    ['cancelled', 'succeeded']
  );
});

for (const cause of ['review', 'push']) {
  it(`gives up on a repair whose last ${cause} mentions the network`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...policy, gateRepairAttempts: 1 });
    script(repo);
    if (cause === 'review') {
      repo.hooks.verdict = async job =>
        job.createdBy === 'merge-queue'
          ? 'CHANGES REQUESTED\nBLOCKER: the fix swallows ECONNRESET'
          : 'APPROVED';
    } else {
      repo.hooks.publish = job =>
        job.metadata.repairFrom
          ? 'git transport failed: network error'
          : undefined;
    }
    const ids = await submitAll(repo, ['bad']);
    await settle(repo);
    const entries = await entriesOf(repo);
    const entry = entries.get(ids.bad);
    assert.equal(entry?.state, 'failed');
    assert.match(String(entry.reason), /ECONNRESET|network error/);
    const alerts = t.eventsOf('alert').map(e => e.data.kind);
    assert.deepEqual(alerts, ['merge.failure']);
    const requests = await t.services.requests.listOpen();
    assert.deepEqual(requests, []);
    await control(repo.ctx, { action: 'retry', id: ids.bad }, 'operator', true);
  });
}

it('starts no repair for a failure the target already has', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, allowBaselineFailures: false });
  repo.hooks.check = async () => failed;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo);
  const started = await repairs(repo);
  assert.deepEqual(started, []);
  const entries = await entriesOf(repo);
  for (const id of Object.values(ids)) {
    assert.equal(entries.get(id)?.state, 'failed');
    assert.match(String(entries.get(id)?.reason), /The target itself fails/);
  }
});

it('lets a repair run only the checks that pass on the target', async () => {
  await using t = await createTestServices();
  const lint = ['npm', 'run', 'lint'];
  const repo = await lab(t, { ...policy, checks: [...policy.checks, lint] });
  repo.hooks.check = async ref => {
    const files = await filesAt(repo, ref);
    return [files.includes('bad') ? failed : 'ok', failed];
  };
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.bad)?.state === 'repairing';
  });
  const [repair] = await repairs(repo);
  assert.deepEqual(repair.metadata.checks, policy.checks);
  // A repair that never passes them counts as an attempt.
  const leased = await repo.queue.lease({ nodeId: 'node' });
  assert.equal(leased?.id, repair.id);
  const error = 'blocked: gate failing\n["npm","test"] (1)\nstill red';
  await repo.queue.fail(repair.id, leased.leaseToken, {
    error,
    retryable: false,
  });
  await processProject(repo.ctx, repo.p);
  const [, second] = await repairs(repo);
  assert.match(second.prompt, /blocked: gate failing.*still red/);
});

it('names a node that is too old to repair checks', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.bad)?.state === 'repairing';
  });
  await repo.serve();
  const [repair] = await repairs(repo);
  // An older executor commits on top of the checkout instead of folding.
  const metadata = { ...repair.metadata, baseCommit: repair.baseRef };
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify(metadata),
    repair.id,
  ]);
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  const entry = entries.get(ids.bad);
  assert.equal(entry?.state, 'failed');
  assert.match(String(entry.reason), /cannot repair checks. Update it/);
  assert.equal(entry.gate?.attempts, 1);
});

it('fails an entry whose repair no node can run because of Git hooks', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  const { nodes, queue, settings } = t.services;
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.bad)?.state === 'repairing';
  });
  await settings.update('gitPolicy', {
    prePush: [{ command: ['npm', 'run', 'lint'] }],
  });
  for (const name of ['capable', 'plain']) {
    await nodes.register({ id: name, name, role: 'standalone', version: '1' });
  }
  const job = await queue.lease({
    nodeId: 'plain',
    unavailable: {},
    noGitHooks: true,
  });
  assert.equal(job, null);
  await processProject(ctx, p);
  const waiting = await entriesOf(repo);
  assert.equal(waiting.get(ids.bad)?.state, 'repairing');

  await nodes.remove('capable', { by: 'test' });
  await processProject(ctx, p);
  const entries = await entriesOf(repo);
  const entry = entries.get(ids.bad);
  assert.equal(entry?.state, 'failed');
  assert.match(
    String(entry.reason),
    /New failures in checks 1\. No matching node has the agent user that Git hooks need/
  );
  const [repair] = await repairs(repo);
  assert.equal(repair.state, 'cancelled');
});

it('stops the agent of an entry that leaves the queue', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  script(repo);
  const ids = await submitAll(repo, ['bad']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.bad)?.state === 'repairing';
  });
  await control(ctx, { action: 'remove', id: ids.bad }, 'operator', true);
  await processProject(ctx, p);
  const [repair] = await repairs(repo);
  assert.equal(repair.state, 'cancelled');
  const old = await readLane(ctx, p);
  await processProject(ctx, p);
  const lane = await readLane(ctx, p);
  assert.deepEqual(lane, old);
});

it('reports a repair that changed nothing', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, gateRepairAttempts: 1 });
  script(repo);
  repo.hooks.repair = async () => {};
  const ids = await submitAll(repo, ['bad']);
  await settle(repo);
  const entries = await entriesOf(repo);
  const entry = entries.get(ids.bad);
  assert.equal(entry?.state, 'failed');
  assert.match(String(entry.reason), /stopped after 1 attempts/);
  assert.match(String(entry.reason), /changed nothing/);
  const requests = await t.services.requests.listOpen();
  assert.deepEqual(requests, []);
  // An owner's retry starts with a full budget.
  script(repo);
  await control(repo.ctx, { action: 'retry', id: ids.bad }, 'operator', true);
  await settle(repo);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'fix', 'target']);
});

it('asks for a decision on every repair if the policy says so', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, autoLandAfterRepair: false });
  script(repo);
  await submitAll(repo, ['bad']);
  /** @type {string|undefined} */
  let id;
  await settle(repo, async () => {
    [{ id } = { id: undefined }] = await repairs(repo);
    const entries = await entriesOf(repo);
    return entries.get(String(id))?.state === 'needs decision';
  });
  const entries = await entriesOf(repo);
  const entry = entries.get(String(id));
  // Whoever wrote the original work cannot approve its repair.
  assert.equal(entry?.author, 'test');
  for (let i = 0; i < 2; i++) {
    await processProject(repo.ctx, repo.p);
  }
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['target']);
});

it('repairs a member that broke its batch after the others landed', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, batchSize: 4, batchWaitSeconds: 0 });
  script(repo);
  const ids = await submitAll(repo, ['a', 'bad', 'c']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.bad)?.state === 'repairing';
  });
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.state, 'landed');
  assert.equal(entries.get(ids.c)?.state, 'landed');
  await settle(repo);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['a', 'bad', 'c', 'fix', 'target']);
});

it('queues each worker once if the process stops before saving', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p, serve } = repo;
  script(repo);
  await submitAll(repo, ['bad']);
  const { kv } = t.services;
  const write = kv.compareAndSet;
  let left = 0;
  kv.compareAndSet = async (namespace, ...args) => {
    if (namespace === 'merge.queue' && left-- <= 0) {
      throw new Error('Process stopped');
    }
    return write(namespace, ...args);
  };
  for (let i = 0; i < 60; i++) {
    left = i % 3;
    await processProject(ctx, p).catch(() => {});
    await serve();
  }
  kv.compareAndSet = write;
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['bad', 'fix', 'target']);
  const all = await workers(repo);
  assert.equal(all.filter(job => job.metadata.repairFrom).length, 1);
  assert.equal(all.filter(job => job.kind === 'review').length, 1);
});
