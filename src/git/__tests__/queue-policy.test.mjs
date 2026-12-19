import assert from 'node:assert/strict';
import { it } from 'node:test';

import { CLI_REFRESH_MS } from '#git/cli-tokens.mjs';
import { buildGrant } from '#git/grant.mjs';
import { createGitModule } from '#git/index.mjs';
import { createTestServices } from '#test/services.mjs';

it('starts no landing worker even with a stored automatic grant', async test => {
  await using t = await createTestServices();
  await t.services.kv.set('merge.queue', 'legacy', {
    automatic: true,
    grant: { actor: 'owner', until: Number.MAX_SAFE_INTEGER },
    entries: [{ state: 'ready', approved: 'old' }],
  });
  const timer = test.mock.method(globalThis, 'setInterval');
  const git = createGitModule();
  const ctx = /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      config: { cluster: { mode: 'standalone' } },
    })
  );
  await git.start?.(ctx);
  try {
    assert.deepEqual(
      timer.mock.calls.map(call => call.arguments[1]),
      [CLI_REFRESH_MS]
    );
  } finally {
    await git.stop?.();
  }
});

it('freezes settings and protects all stored bases at enqueue and push', async () => {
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
  await assert.rejects(
    projects.create({ ...source, providerOverrides: overrides }),
    /disabled/
  );
  const project = await projects.create(source);
  await assert.rejects(
    settings.update('mergeQueue', { enabled: true }),
    /disabled/
  );
  await assert.rejects(
    settings.updateMany({ mergeQueue: { approvalMode: 'standing' } }),
    /disabled/
  );
  await assert.rejects(
    projects.update(project.id, { providerOverrides: overrides }),
    /disabled/
  );
  await t.store.run('UPDATE projects SET provider_overrides = ? WHERE id = ?', [
    JSON.stringify(overrides),
    project.id,
  ]);
  await t.store.run(
    'INSERT INTO settings (key,value,version,updated_at) VALUES (?,?,1,0)',
    [
      'mergeQueue',
      JSON.stringify({ enabled: true, baseBranches: ['production'] }),
    ]
  );
  settings.invalidate();
  await assert.rejects(
    projects.update(project.id, { providerOverrides: {} }),
    /disabled/
  );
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
