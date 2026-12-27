import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';

import { createExecutorHarness, cleanupExecutors } from '#test/executor.mjs';

import { createGitModule } from '../index.mjs';

it('reviews on time while a publication retry hangs', async t => {
  const h = await createExecutorHarness();
  cleanupExecutors(t, h, h.executor());
  const hanging = Promise.withResolvers();
  let retries = 0;
  let ticks = 0;
  const reviews = /** @type {any} */ ({
    recoverPushes: () => {
      retries += 1;
      return hanging.promise;
    },
    tick: async () => {
      ticks += 1;
    },
  });
  const module = createGitModule();
  t.mock.timers.enable({ apis: ['setInterval'] });
  await module.start?.({ ...h.ctx, services: { ...h.services, reviews } });
  for (let round = 0; round < 3; round += 1) {
    t.mock.timers.tick(5000);
    await settle();
  }
  assert.equal(retries, 1);
  assert.equal(ticks, 3);
  hanging.resolve(undefined);
  await module.stop?.();
});
