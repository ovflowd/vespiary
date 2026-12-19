import assert from 'node:assert/strict';
import { it } from 'node:test';

import { CLI_REFRESH_MS } from '#git/cli-tokens.mjs';
import { buildGrant } from '#git/grant.mjs';
import { createGitModule } from '#git/index.mjs';
import { createTestServices } from '#test/services.mjs';

it('starts one landing worker even with a stored automatic grant', async test => {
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
      [CLI_REFRESH_MS, 15000]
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
