import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  it(`counts the tries of failed work on its first job (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    await createProject(t.services);
    // Whoever queues a job cannot say how often it was tried.
    const { id, metadata } = await queue.enqueue(
      {
        project: 'demo',
        title: 'broken',
        prompt: 'p',
        maxAttempts: 1,
        metadata: { agentTries: { used: -9 } },
      },
      { by: 'test' }
    );
    assert.equal(metadata.agentTries, undefined);
    const fail = async () => {
      const job = await queue.lease({ nodeId: 'primary' });
      assert.ok(job);
      await queue.fail(job.id, job.leaseToken, {
        error: 'exit 1',
        retryable: false,
      });
    };
    const again = () =>
      queue.limitTries(id, () => queue.retry(id, { by: 'test' }));

    await fail();
    for (let tried = 0; tried < 2; tried++) {
      await again();
      await fail();
    }
    for (let refused = 0; refused < 2; refused++) {
      await assert.rejects(again(), /a person decides/);
    }

    // Two calls made together cannot both take the last try.
    const copy = await queue.enqueue(
      { project: 'demo', title: 'other', prompt: 'p', maxAttempts: 1 },
      { by: 'test' }
    );
    await fail();
    await queue.limitTries(copy.id, () => queue.retry(copy.id, { by: 'test' }));
    await fail();
    let ran = 0;
    const run = async () => void ran++;
    const both = await Promise.allSettled([
      queue.limitTries(copy.id, run),
      queue.limitTries(copy.id, run),
    ]);
    assert.deepEqual(both.map(one => one.status).toSorted(), [
      'fulfilled',
      'rejected',
    ]);
    assert.equal(ran, 1);

    // A call that queues nothing spends no try.
    const third = await queue.enqueue(
      { project: 'demo', title: 'third', prompt: 'p', maxAttempts: 1 },
      { by: 'test' }
    );
    await fail();
    for (let i = 0; i < 4; i++) {
      await assert.rejects(
        queue.limitTries(third.id, () => Promise.reject(new Error('no'))),
        /^Error: no$/
      );
    }

    const alerts = t
      .eventsOf('alert')
      .filter(({ data }) => data.kind === 'job.tries');
    assert.equal(alerts.length, 2);
  });
}
