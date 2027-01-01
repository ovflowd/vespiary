import assert from 'node:assert/strict';
import { appendFile, readFile, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

describe('a node with a clone it cannot repair', () => {
  it('keeps the attempts of its jobs, alerts once and takes other projects', async t => {
    const h = await createExecutorHarness();
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    for (const name of ['demo', 'other']) {
      const source = await createSourceRepo();
      h.track(source);
      await h.services.projects.create({
        name,
        sourceKind: 'git',
        source: `file://${source}`,
      });
    }
    /**
     * @param {string} project - Where it works
     * @returns {Promise<{ id: string }>} The queued job
     */
    const enqueue = project =>
      h.services.queue.enqueue(
        {
          project,
          title: project,
          prompt: 'x',
          provider: 'claude',
          maxAttempts: 1,
        },
        { by: 'test' }
      );
    await executor.start();
    const first = await enqueue('demo');
    await waitForState(h.services, first.id, ['succeeded']);
    const packed = join(h.paths.repo('demo'), '.git', 'packed-refs');
    const before = await readFile(packed, 'utf8');
    await appendFile(packed, 'cut off');

    const broken = await enqueue('demo');
    await waitUntil(() => h.eventsOf('job.requeued').length > 0, {
      what: 'the job to go back into the queue',
    });
    const next = await enqueue('demo');
    const elsewhere = await enqueue('other');
    await waitForState(h.services, elsewhere.id, ['succeeded']);

    const waiting = await h.services.queue.list({ state: 'queued' });
    assert.deepEqual(
      waiting.map(job => [job.id, job.attempts]).toSorted(),
      [
        [broken.id, 0],
        [next.id, 0],
      ].toSorted()
    );
    const requeued = await h.services.jobs.get(broken.id);
    assert.equal(requeued.failureKind, 'git');
    assert.match(String(requeued.error), /damaged and could not be repaired/);
    const alerts = h
      .eventsOf('alert')
      .filter(event => event.data.kind === 'clone.damaged');
    assert.equal(alerts.length, 1);
    await truncate(packed);
    await writeFile(packed, before);
  });
});
