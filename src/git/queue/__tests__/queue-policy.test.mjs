/** @import { Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeQueueSchema } from '#config/sections/merge-queue.mjs';
import { SECTION_SCHEMAS } from '#config/settings.mjs';
import { CLI_REFRESH_MS } from '#git/cli-tokens.mjs';
import { CREDENTIAL_RETRY_MS } from '#git/credential-wait.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { buildGrant } from '#git/grant.mjs';
import { createGitModule } from '#git/index.mjs';
import { laneFor } from '#git/queue/policy.mjs';
import { backfill } from '#store/migrations/018_serial_queue.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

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

it('finds the queue that 0.3 stored under its settings, and keeps one key for all settings', async () => {
  const defaults = mergeQueueSchema.parse({
    enabled: true,
    checks: [['npm', 'test']],
  });
  const land = { mergeMethod: 'rebase', checks: [['make', 'check']] };
  // Under standing approval the repair settings count too, unless they add
  // nothing to what a grant may land: with autoland after a repair, the queue
  // starts over once and its grant ends.
  const mergeQueue = {
    checks: [],
    approvalMode: 'standing',
    approvalHours: 8,
    autoLandAfterRepair: false,
  };
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      services: {
        settings: {
          // The terms of a standing grant read the review settings too.
          get: async (/** @type {string} */ section) =>
            section === 'swarm' ? SECTION_SCHEMAS.swarm.parse({}) : defaults,
        },
      },
    })
  );
  const keys = new Set();
  // Recorded from c754bf834. Up to 0.3.0-rc.5 waiting work was stored under
  // these digests, so a different one makes it disappear with the update.
  for (const [providerOverrides, expected] of /** @type {const} */ ([
    [{}, '33d97474e7bec3977e9a6a155257a029dafb6ce8e533e9a95259b1bbfd506cb5'],
    [
      { land },
      'faaa0771e8cd200d51c0cdc913d36c78b95775e7a531758b9ce1aeadd14771ad',
    ],
    [
      { mergeQueue },
      'c006b6acb6e53c57f891d311afe5217abe4c7d1bf0c65011e8d40643d8f75374',
    ],
    [
      { land, mergeQueue },
      '21aca6a47842991076df99b402542447cf78f107cba23d4bdc62e9ec1f0add52',
    ],
  ])) {
    const project = /** @type {Project} */ ({
      id: 'p_demo',
      source: 'https://example.org/repo',
      sourceKind: 'git',
      pushBranches: true,
      defaultBranch: 'main',
      providerOverrides,
    });
    const { key, terms } = await laneFor(ctx, project);
    assert.equal(terms, expected);
    keys.add(key);
    if ('mergeQueue' in providerOverrides) {
      const repairs = { ...mergeQueue, autoLandAfterRepair: true };
      const counted = await laneFor(ctx, {
        ...project,
        providerOverrides: { ...providerOverrides, mergeQueue: repairs },
      });
      assert.notEqual(counted.terms, terms);
      assert.equal(counted.key, key);
    }
    const elsewhere = { ...project, source: 'https://example.org/moved' };
    const moved = await laneFor(ctx, elsewhere);
    assert.notEqual(moved.key, key);
  }
  assert.equal(keys.size, 1);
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
