import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const driver of DRIVERS) {
  describe(`jobs service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('reads files, records progress and acks finished jobs', async () => {
      const project = await createProject(t.services);
      const job = await t.services.queue.enqueue(
        { project: project.name, title: 'a', prompt: 'p' },
        { by: 'a' }
      );
      const files = t.services.jobs.files(job.id);
      await mkdir(files.dir, { recursive: true });
      await writeFile(files.output, '{"type":"text"}\n{"type":"usage"}\n');
      await writeFile(files.stderr, 'warn\n');
      await writeFile(files.result, '# Done\n');
      const output = await t.services.jobs.readOutput(job.id, { tail: 1 });
      assert.equal(output.text, '{"type":"usage"}\n');
      const log = await t.services.jobs.readLog(job.id);
      assert.equal(log.text, 'warn\n');
      const result = await t.services.jobs.readResult(job.id);
      assert.equal(result, '# Done\n');
      await assert.rejects(t.services.jobs.readResult('j_missing'), {
        code: 'E_NOT_FOUND',
      });

      await t.services.jobs.progress(job.id, '  step 1\n of 3 ', {
        by: 'agent',
      });
      const [progress] = t.eventsOf('job.progress');
      assert.equal(progress?.data.text, 'step 1 of 3');

      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.complete(job.id, String(leased?.leaseToken), {});
      const unacked = await t.services.jobs.unacked();
      assert.deepEqual(
        unacked.map(item => item.id),
        [job.id]
      );
      const acked = await t.services.jobs.ack([job.id, job.id], { by: 'orch' });
      assert.deepEqual(acked, { acked: [job.id] });
      const none = await t.services.jobs.unacked();
      assert.equal(none.length, 0);
      const counts = await t.services.jobs.counts();
      assert.equal(counts.succeeded, 1);
      assert.equal(counts.queued, 0);
      const listed = await t.services.jobs.list({
        state: 'succeeded',
        project: project.name,
      });
      assert.equal(listed.length, 1);
    });
  });
}
