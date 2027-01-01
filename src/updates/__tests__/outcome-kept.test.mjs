import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { holdAfter } from '#test/hold-after.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { UpdatesRunner } from '../runner.mjs';
import { getReport, saveReport } from '../state.mjs';
import { debianHost, fakeSystem } from './fake-system.mjs';

for (const driver of DRIVERS) {
  it(`keeps an outcome that is saved in the middle of a scan's save (${driver})`, async context => {
    await using t = await createTestServices({ driver });
    const scanned = /** @type {any} */ ({
      nodeId: t.nodeId,
      checkedAt: 1,
      items: [],
      system: {},
    });
    await saveReport(t.services, scanned);
    const last = { requestId: 'r_1', target: 'x', ok: true, at: 5 };
    const ended = holdAfter(
      context,
      t.store,
      sql => sql.includes('FROM kv') && t.store.inTx(),
      () => saveReport(t.services, { ...scanned, last })
    );
    await saveReport(t.services, { ...scanned, checkedAt: 2 });
    await ended;
    const stored = await getReport(t.services, t.nodeId);
    assert.deepEqual(stored?.last, last);
  });

  it(`keeps the outcome of an update that ends while a scan runs (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const deps = fakeSystem({ ...debianHost(), installedVersion: '2.0.0' });
    const ctx = /** @type {any} */ ({
      config: { cluster: { mode: 'standalone' } },
      services: t.services,
      nodeId: t.nodeId,
      clock: t.clock,
      log: createLogger({ level: 'silent' }),
      paths: t.paths,
      isLeader: () => true,
    });
    const runner = new UpdatesRunner(deps);
    const before = await runner.scan(ctx, false);
    const last = /** @type {any} */ ({
      requestId: 'r_1',
      target: 'agent:claude',
      ok: true,
      from: '1.0.0',
      to: '2.0.0',
      at: t.clock.now(),
    });
    const { run } = deps;
    let ended = false;
    deps.run = async (...args) => {
      if (!ended) {
        ended = true;
        await saveReport(t.services, { ...before, last });
      }
      return run(...args);
    };
    const scanned = await runner.scan(ctx, true);
    assert.ok(ended);
    const stored = await getReport(t.services, t.nodeId);
    assert.deepEqual(stored?.last, last);
    assert.deepEqual(scanned.last, last, 'what a satellite sends on');
  });
}
