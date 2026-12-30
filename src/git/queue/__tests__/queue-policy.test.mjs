/** @import { Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { CLI_REFRESH_MS } from '#git/cli-tokens.mjs';
import { CREDENTIAL_RETRY_MS } from '#git/credential-wait.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { buildGrant } from '#git/grant.mjs';
import { createGitModule } from '#git/index.mjs';
import { backfill } from '#store/migrations/018_serial_queue.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

it('starts one landing worker even with a stored automatic grant', async test => {
  await using t = await createTestServices();
  await t.services.kv.set('merge.queue', 'legacy', {
    automatic: true,
    grant: { actor: 'owner', until: Number.MAX_SAFE_INTEGER },
    entries: [{ state: 'ready', approved: 'old' }],
  });
  const timer = test.mock.method(globalThis, 'setInterval');
  const git = createGitModule();
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      config: { cluster: { mode: 'standalone' } },
    })
  );
  await git.start?.(ctx);
  try {
    assert.deepEqual(
      timer.mock.calls.map(call => call.arguments[1]),
      [
        5000,
        CLI_REFRESH_MS,
        5000, // Queued run cancellation is independent of CI observation.
        CREDENTIAL_RETRY_MS,
        5000,
        5000,
        30000,
        60000,
        15000,
        5000,
      ]
    );
  } finally {
    await git.stop?.();
  }
});

it('updates settings and protects all stored bases at enqueue and push', async () => {
  await using t = await createTestServices();
  const { settings, projects, queue } = t.services;
  const overrides = {
    mergeQueue: { baseBranches: ['stable'] },
    land: { baseBranches: ['old'] },
  };
  const source = {
    name: 'demo',
    sourceKind: /** @type {const} */ ('git'),
    source: 'https://example.org/repo',
    defaultBranch: 'trunk',
    pushBranches: true,
  };
  const project = await projects.create({
    ...source,
    providerOverrides: overrides,
  });
  await settings.update('mergeQueue', {
    enabled: true,
    baseBranches: ['production'],
  });
  const grant = await buildGrant(
    {
      services: t.services,
      host: { fetch, now: Date.now },
      log: { warn() {} },
    },
    { jobId: 'j', projectId: project.id, purpose: 'push', mode: 'rw' }
  );
  for (const branch of ['stable', 'production', 'old', 'trunk']) {
    assert.ok(grant.branchRules?.includes(branch));
    await assert.rejects(
      queue.enqueue(
        { project: 'demo', title: 'work', prompt: 'work', branch },
        { by: 'agent' }
      ),
      /protected/
    );
  }
  await t.store.run("UPDATE settings SET value = ? WHERE key = 'mergeQueue'", [
    JSON.stringify({ baseBranches: [42] }),
  ]);
  settings.invalidate();
  await assert.rejects(
    queue.enqueue(
      { project: 'demo', title: 'work', prompt: 'work', branch: 'stable' },
      { by: 'agent' }
    ),
    /Cannot determine protected/
  );
});

for (const driver of DRIVERS) {
  it(`repairs stored serial queue policies without losing protected bases on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    const { projects, settings, queue } = t.services;
    const p = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      defaultBranch: 'trunk',
      source: 'https://example.org/repo',
      pushBranches: true,
    });
    const global = {
      baseBranches: ['production'],
      maxRetries: 9,
      speculativeGroupSize: 2,
    };
    const overrides = {
      mergeQueue: { baseBranches: ['stable'], speculativeGroupSize: 2 },
      land: { speculativeGroupSize: 16 },
      protectedBranches: ['extra'],
    };
    await settings.update('mergeQueue', {});
    await t.store.run("UPDATE settings SET value=? WHERE key='mergeQueue'", [
      JSON.stringify(global),
    ]);
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      JSON.stringify(overrides),
      p.id,
    ]);
    settings.invalidate();
    const policy = await settings.get('mergeQueue');
    assert.equal(policy.speculativeGroupSize, 1);
    const project = await projects.get(p.id);
    const expected = {
      ...overrides,
      mergeQueue: { ...overrides.mergeQueue, speculativeGroupSize: 1 },
      land: { speculativeGroupSize: 1 },
    };
    assert.deepEqual(project.providerOverrides, expected);
    /**
     * @param {string} branch - Requested job branch
     * @returns {Promise<Job>}
     */
    const enqueue = branch =>
      queue.enqueue(
        { project: p.id, title: 'work', prompt: 'work', branch },
        { by: 'agent' }
      );
    const work = await queue.enqueue(
      { project: p.id, title: 'work', prompt: 'work' },
      { by: 'agent' }
    );
    const lease = await queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    const workBranch = `vespiary/${work.id}`;
    await queue.markRunning(work.id, lease.leaseToken, { branch: workBranch });
    await queue.enqueue(
      {
        project: p.id,
        title: 'fix',
        prompt: 'fix',
        parentId: work.id,
        branch: `${workBranch}-r1`,
      },
      { by: 'agent' }
    );
    await assert.rejects(enqueue('feature'), /non-job branch/);
    for (const branch of ['production', 'stable', 'extra']) {
      await assert.rejects(enqueue(branch), /protected/);
    }
    await backfill(t.store, { driver, now: Date.now() });
    const row = await t.store.get(
      "SELECT value FROM settings WHERE key='mergeQueue'"
    );
    const saved = await t.store.get(
      'SELECT provider_overrides FROM projects WHERE id=?',
      [p.id]
    );
    assert.deepEqual(
      driver === 'sqlite' ? JSON.parse(row?.value) : row?.value,
      { ...global, speculativeGroupSize: 1 }
    );
    assert.deepEqual(
      driver === 'sqlite'
        ? JSON.parse(saved?.provider_overrides)
        : saved?.provider_overrides,
      expected
    );
    const checks = await doctorChecks(t.services, Date.now());
    assert.equal(checks.find(c => c.id === 'merge-queue')?.status, 'warn');
    await projects.update(p.id, { providerOverrides: expected });
    await t.store.run("UPDATE settings SET value=? WHERE key='mergeQueue'", [
      JSON.stringify({ baseBranches: [42] }),
    ]);
    await settings.update(
      'mergeQueue',
      { baseBranches: ['new'] },
      { replace: true }
    );
    const repaired = await settings.get('mergeQueue');
    assert.deepEqual(repaired.baseBranches, ['new']);
  });
}
