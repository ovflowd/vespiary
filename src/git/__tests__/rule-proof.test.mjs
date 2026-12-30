import assert from 'node:assert/strict';
import { it } from 'node:test';

import { bindChecks, ruleDigest } from '#executor/check-selection.mjs';
import { MIN_PRIORITY } from '#services/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { startProof } from '../rule-proof.mjs';

it('queues one job behind all other work, on the target and with the readers', async () => {
  await using t = await createTestServices();
  const { projects, kv, jobs } = t.services;
  const { id } = await createProject(t.services);
  const checks = [
    { name: 'unit', command: ['test'] },
    { name: 'lint', command: ['lint'] },
  ];
  const checkReaders = [
    { command: ['test'], reader: /** @type {const} */ ('node') },
  ];
  await projects.update(id, {
    providerOverrides: {
      checkSelection: { checks },
      mergeQueue: {
        checks: checks.map(c => c.command),
        checkReaders,
        baseBranches: ['next'],
      },
    },
  });
  const project = await projects.get(id);
  const rule = {
    kind: 'code',
    match: ['src/**'],
    selects: ['unit'],
    by: 'person:a',
    why: 'code',
  };
  const digest = ruleDigest(rule, bindChecks(checks, checkReaders, project));
  await kv.set('check.catalog', id, [
    { rule, digest, count: 2, paths: [], probeable: 'all' },
  ]);
  const ctx = /** @type {any} */ (t);
  await assert.rejects(
    startProof(ctx, project, digest, () =>
      Promise.reject(new Error('refused'))
    ),
    /refused/
  );
  const [before] = await projects.checkRules(id);
  assert.equal(before.lastProof, undefined);
  await startProof(ctx, project, digest, () => Promise.resolve());
  const [after] = await projects.checkRules(id);
  const job = await jobs.get(String(after.lastProof?.job));
  assert.equal(job.priority, MIN_PRIORITY);
  assert.equal(job.mode, 'ro');
  assert.equal(job.baseRef, 'next');
  assert.equal(job.createdBy, 'merge-queue');
  assert.deepEqual(job.metadata.checks, [['test'], ['lint']]);
  assert.deepEqual(job.metadata.comparison, { readers: ['node', null] });
  assert.equal(job.metadata.shadowBase, undefined);
  assert.deepEqual(job.metadata.ruleProof, {
    digest,
    probes: before.required.probes,
  });
});
