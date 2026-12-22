import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const gib = 2 ** 30;
const offer = { free: 8 * gib, ceiling: 4 * gib, auto: true };

for (const driver of DRIVERS) {
  it(`learns a bounded recent p90 per workload and resets it (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await createProject(t.services);
    const { queue } = t.services;
    for (let index = 0; index < 30; index += 1) {
      const job = await queue.enqueue(
        { project: project.id, title: 'Build', prompt: 'Build' },
        { by: 'test' }
      );
      const lease = await queue.lease({ nodeId: 'n1', memory: offer });
      assert.equal(lease?.id, job.id);
      t.clock.advance(1);
      const peak = index < 6 ? 4 * gib : index * 2 ** 20;
      await queue.complete(job.id, String(lease?.leaseToken), {
        memory: { peak, oom: false },
      });
    }
    const job = await queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build' },
      { by: 'test' }
    );
    const lease = await queue.lease({
      nodeId: 'n1',
      memory: { ...offer, free: gib },
    });
    assert.equal(lease?.memoryEstimate, 27 * 2 ** 20);
    assert.equal(lease?.id, job.id);
    const fix = await queue.enqueue(
      { project: project.id, title: 'Fix tests', prompt: 'Fix' },
      { by: 'test' }
    );
    const unseen = await queue.lease({ nodeId: 'n1', memory: offer });
    assert.equal(unseen?.id, fix.id);
    assert.equal(unseen?.memoryEstimate, 1.5 * gib);
    t.clock.advance(31 * 86400_000);
    const history = await queue.memoryHistoryStatus();
    assert.deepEqual(history, { profiles: 1, stale: 1 });
    const reset = await queue.resetMemoryHistory();
    assert.equal(reset.removed, 24);
  });

  it(`evicts the oldest samples across profiles (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await createProject(t.services);
    await t.store.run(`WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2048
    )
    INSERT INTO job_memory_history (sample_id, profile, at, peak)
    SELECT CAST(i AS TEXT), CAST(i AS TEXT), i, 1 FROM n`);
    const { queue } = t.services;
    const job = await queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build' },
      { by: 'test' }
    );
    const lease = await queue.lease({ nodeId: 'n1', memory: offer });
    await queue.complete(job.id, String(lease?.leaseToken), {
      memory: { peak: gib, oom: false },
    });
    const oldest = await t.store.get(
      "SELECT sample_id FROM job_memory_history WHERE sample_id = '1'"
    );
    assert.equal(oldest, undefined);
    const history = await queue.memoryHistoryStatus();
    assert.equal(history.profiles, 2048);
  });

  it(`does not hold memory for a job whose account cannot run (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await createProject(t.services);
    const { accounts, queue } = t.services;
    const disabled = await accounts.create({
      provider: 'codex',
      label: 'primary',
      authKind: 'api_key',
      secret: 'test',
      enabled: false,
    });
    const blocked = await queue.enqueue(
      {
        project: project.id,
        title: 'Design',
        prompt: 'Design',
        provider: 'codex',
        accountId: disabled.id,
        priority: 10,
      },
      { by: 'test' }
    );
    await t.store.run('UPDATE jobs SET memory_retry = ? WHERE id = ?', [
      3 * gib,
      blocked.id,
    ]);
    const ready = await queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build' },
      { by: 'test' }
    );
    const lease = await queue.lease({
      nodeId: 'n1',
      memory: { ...offer, free: 2 * gib },
      memoryBlocked: () => assert.fail('A held pin reserved memory'),
    });
    assert.equal(lease?.id, ready.id);
  });

  it(`retries a confirmed OOM once without using an attempt (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await createProject(t.services);
    const { queue } = t.services;
    const job = await queue.enqueue(
      {
        project: project.id,
        title: 'Design',
        prompt: 'Design',
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    const lease = await queue.lease({ nodeId: 'n1', memory: offer });
    assert.equal(lease?.memoryEstimate, 1.5 * gib);
    const failure = {
      error: 'ran out of memory',
      retryable: false,
      memory: { oom: true, peak: 2 * gib },
    };
    const requeued = await queue.fail(
      job.id,
      String(lease?.leaseToken),
      failure
    );
    assert.equal(requeued.state, 'queued');
    assert.equal(requeued.failureKind, 'memory');
    assert.equal(requeued.attempts, 0);
    let waited = false;
    const waiting = await queue.lease({
      nodeId: 'n1',
      memory: { ...offer, free: 2 * gib },
      memoryBlocked: () => {
        waited = true;
      },
    });
    assert.equal(waiting, null);
    assert.ok(waited);
    const retry = await queue.lease({
      nodeId: 'n1',
      memory: { ...offer, auto: false },
    });
    assert.equal(retry?.memoryEstimate, 3 * gib);
    const failed = await queue.fail(job.id, String(retry?.leaseToken), failure);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.attempts, 1);
    assert.equal(failed.memoryPeak, 2 * gib);
    await queue.enqueue(
      { project: project.id, title: 'Design another view', prompt: 'Design' },
      { by: 'test' }
    );
    const next = await queue.lease({ nodeId: 'n1', memory: offer });
    assert.equal(next?.memoryEstimate, 4 * gib);
  });
}
