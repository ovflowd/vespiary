import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createTestServices } from '#test/services.mjs';

import { createGitModule } from '../../index.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

it('ends the merge queue pass under way before the store closes', async t => {
  /** @type {string[]} */
  const logged = [];
  const log = createLogger({
    level: 'info',
    destination: { write: line => void logged.push(line) },
  });
  const test = await createTestServices({ log });
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...test,
      log,
      env: {},
      config: { cluster: { mode: 'standalone' } },
      isLeader: () => true,
      verifyLeader: async () => true,
    })
  );
  const { projects, kv } = test.services;
  for (const name of ['one', 'two', 'three']) {
    await projects.create({
      name,
      sourceKind: 'git',
      source: `file:///nowhere/${name}.git`,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: { mergeQueue: { enabled: true } },
    });
  }

  const reached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const read = kv.get;
  let branches = 0;
  t.mock.method(
    kv,
    'get',
    async (/** @type {string} */ ns, /** @type {string} */ key) => {
      if (ns === 'merge.leases' && key.startsWith('base:')) {
        branches += 1;
        reached.resolve(undefined);
        await gate.promise;
      }
      return read(ns, key);
    }
  );
  t.mock.timers.enable({ apis: ['setInterval'] });
  const git = createGitModule();
  await git.start?.(ctx);
  t.mock.timers.tick(15_000);
  await reached.promise;

  const stopped = git.stop?.();
  gate.resolve(undefined);
  await stopped;
  await test.cleanup();
  // What a pass left behind would do to the closed store.
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(branches, 1, 'no further branch is started');
  assert.deepEqual(
    logged.filter(line => /not open/.test(line)),
    []
  );
});
