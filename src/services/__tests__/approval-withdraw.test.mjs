import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

const by = { by: 'tester' };

for (const driver of DRIVERS) {
  it(`withdraws the questions of an ended job and keeps what acts later (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals, queue, tokens } = t.services;
    const project = await createProject(t.services);
    const job = await queue.enqueue(
      { project: project.id, title: 'Release', prompt: 'Work.' },
      by
    );
    const token = await tokens.create({
      label: `job ${job.id}`,
      role: 'agent',
      ttl: MINUTE_MS,
      scope: `job:${job.id}`,
    });
    const gate = await approvals.create({
      kind: 'gate',
      summary: 'git push --force',
      requestedBy: 'token:agent',
      jobId: job.id,
    });
    const own = await approvals.create({
      kind: 'deploy',
      summary: 'Deploy it?',
      requestedBy: `token:job ${job.id}`,
      requesterId: token.id,
      jobId: job.id,
    });
    const about = await approvals.create({
      kind: 'deploy',
      summary: 'Ship the finished work?',
      requestedBy: 'token:orchestrator',
      jobId: job.id,
    });
    const write = await approvals.create(
      {
        kind: 'source.write',
        summary: 'Write 1 file',
        requestedBy: 'vespiary',
        jobId: job.id,
      },
      { system: true }
    );

    await approvals.expireDue();
    const waiting = await approvals.pending();
    assert.equal(waiting.length, 4);

    await queue.cancel(job.id, by);
    await approvals.expireDue();

    for (const { ref } of [gate, own]) {
      const gone = await approvals.get(ref);
      assert.equal(gone.state, 'cancelled');
      assert.equal(gone.decidedBy, 'Vespiary');
      assert.match(String(gone.detail.withdrawn), /job that asked has ended/);
    }
    const open = await approvals.pending();
    assert.deepEqual(
      open.map(({ ref }) => ref).toSorted(),
      [about.ref, write.ref].toSorted()
    );
  });
}
