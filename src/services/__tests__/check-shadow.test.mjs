/** @import {CheckRun} from '#executor/check-report.mjs' */
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { it } from 'node:test';

import { checkNote } from '#executor/check-report.mjs';
import { plan } from '#executor/check-selection.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { proof } from '../check-shadow.mjs';

const checks = [
  { name: 'lint', command: ['lint'] },
  { name: 'unit', command: ['test'] },
];
const rule = {
  kind: 'docs',
  match: ['docs/**'],
  selects: ['lint'],
  why: 'docs only',
  by: 'person:a',
};
const base = 'a'.repeat(40);
const input = {
  checks,
  rules: [rule],
  base,
  target: base,
  paths: ['docs/a'],
  landed: [],
  files: ['docs/a'],
  special: false,
};
it('keeps legacy checkSelection overrides editable after upgrade', async () => {
  await using t = await createTestServices();
  const { projects } = t.services;
  const legacy = [{ enabled: false }, 'custom', null, { checks: [] }];
  for (const [i, checkSelection] of legacy.entries()) {
    const { id } = await createProject(t.services, `legacy-${i}`);
    const providerOverrides = { codex: 'project-model', checkSelection };
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      JSON.stringify(providerOverrides),
      id,
    ]);
    const invalid = await projects.invalidSettings();
    assert.deepEqual(invalid, []);
    const current = await projects.get(id);
    assert.deepEqual(current.providerOverrides, { codex: 'project-model' });
    await assert.rejects(
      projects.create({
        name: `new-${i}`,
        sourceKind: 'path',
        source: `/srv/new-${i}`,
        providerOverrides,
      }),
      /Invalid project policy/
    );
    await assert.rejects(
      projects.update(id, { providerOverrides }),
      /Invalid project policy/
    );
    await projects.update(id, { providerOverrides: current.providerOverrides });
    const exported = await projects.list({ includeLegacyCi: true });
    assert.deepEqual(
      exported.find(p => p.id === id)?.providerOverrides,
      providerOverrides
    );
    const repaired = await projects.update(id, {
      providerOverrides: {
        ...current.providerOverrides,
        checkSelection: { checks },
      },
    });
    assert.deepEqual(repaired.providerOverrides.checkSelection, { checks });
    const cleared = await projects.update(id, {
      providerOverrides: current.providerOverrides,
    });
    assert.deepEqual(cleared.providerOverrides, current.providerOverrides);
  }
});
it('sizes proof with a nonzero floor and more for guards and earlier misses', () => {
  const small = proof(1, 0, 0, false);
  assert.ok(small.probes > 0 && small.jobs > 0 && small.failures > 0);
  assert.ok(proof(1000, 20, 2, true).jobs > small.jobs);
});
it('records missed checks once, demotes the digest and blocks trust without probes', async () => {
  await using t = await createTestServices();
  const { projects, queue, kv } = t.services;
  const project = await createProject(t.services);
  const overrides = {
    checkSelection: { checks },
    mergeQueue: { checks: checks.map(c => c.command) },
  };
  await projects.update(project.id, { providerOverrides: overrides });
  const shadow = await plan(input);
  const { digest } = shadow.rules[0];
  await kv.set('check.rules', project.id, {
    [digest]: {
      status: 'trusted',
      jobs: 20,
      failures: 5,
      probes: 12,
      misses: [],
    },
  });
  const test = {
    id: 'b'.repeat(64),
    name: 'one',
    file: 'a.test.mjs',
    message: 'c'.repeat(64),
  };
  const run = {
    index: 1,
    base,
    command: 'test',
    commandId: hash('sha256', '["test"]'),
    code: 1,
    reason: 'exit',
    durationMs: 12,
    tests: [{ ...test, status: 'failed' }],
  };
  const checkRuns = /** @type {CheckRun[]} */ ([
    {
      ...run,
      index: 0,
      commandId: hash('sha256', '["lint"]'),
      code: 0,
      tests: undefined,
    },
    {
      ...run,
      code: 0,
      state: 'target',
      tests: [{ ...test, status: 'passed' }],
    },
    { ...run, state: 'retry' },
    { ...run, state: 'blocked' },
  ]);
  for (let i = 0; i < 2; i++) {
    await queue.enqueue(
      { project: project.name, title: 'docs', prompt: 'edit' },
      { by: 'a' }
    );
    const job = await queue.lease({ nodeId: 'n' });
    assert.ok(job);
    const done = await queue.fail(job.id, job.leaseToken, {
      error: 'gate',
      retryable: false,
      checkRuns,
      shadow,
    });
    assert.equal(done.metadata.checkShadow.misses[0].check, 'unit');
    assert.equal(done.metadata.checkShadow.savedMs, 36);
    assert.equal(done.metadata.checkShadow.mode, i === 0 ? 'selected' : 'full');
    assert.match(
      checkNote(done.metadata.checkRuns, done.metadata.checkShadow),
      /unit/
    );
  }
  const [view] = await projects.checkRules(project.id);
  assert.equal(view.status, 'draft');
  assert.equal(view.misses.length, 2);
  assert.ok(view.missing.probes > 0);
  const alerts = await t.store.all("SELECT * FROM events WHERE type='alert'");
  assert.equal(
    alerts.filter(a => JSON.stringify(a).includes('check.miss')).length,
    1
  );
  await assert.rejects(
    projects.decideCheck(
      project.id,
      { digest, action: 'trust' },
      async () => {}
    ),
    /proof/i
  );
  await projects.decideCheck(
    project.id,
    { digest, action: 'retire' },
    async () => {}
  );
  const [retired] = await projects.checkRules(project.id);
  assert.equal(retired.status, 'retired');
});

it('records the full queue comparison against a separate target and ignores a recovered retry', async () => {
  await using t = await createTestServices();
  const { projects, queue } = t.services;
  const project = await createProject(t.services);
  await projects.update(project.id, {
    providerOverrides: {
      checkSelection: { checks },
      mergeQueue: { checks: checks.map(c => c.command) },
    },
  });
  const shadow = await plan(input);
  const test = {
    id: 'a'.repeat(64),
    name: 'case',
    file: 'x.test.mjs',
    status: 'passed',
  };
  const target = {
    index: 1,
    command: 'test',
    commandId: hash('sha256', '["test"]'),
    code: 0,
    reason: 'exit',
    durationMs: 12,
    state: 'target',
    tests: [test],
  };
  const run = {
    ...target,
    code: 1,
    base,
    state: 'retry',
    tests: [{ ...test, status: 'failed' }],
  };
  for (const flaky of [true, false]) {
    await queue.enqueue(
      {
        project: project.name,
        title: 'candidate',
        prompt: 'check',
        mode: 'ro',
        metadata: { comparison: { targetRuns: [target], checkBase: base } },
      },
      { by: 'merge-queue' }
    );
    const job = await queue.lease({ nodeId: 'n' });
    assert.ok(job);
    const done = await queue.complete(job.id, job.leaseToken, {
      shadow,
      metadata: {
        checkRuns: [
          run,
          flaky
            ? { ...target, base, state: 'flaky' }
            : { ...run, state: 'blocked' },
        ],
      },
    });
    assert.equal(done.metadata.checkShadow.misses.length, flaky ? 0 : 1);
    assert.equal(done.metadata.checkShadow.complete, false);
  }
});
