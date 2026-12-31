import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { SQLITE_BUSY_TIMEOUT_MS } from '#store/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createRunnersModule } from '../index.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('runner routes', () => {
  /** @type {TestDaemon} */
  let d;

  before(async () => {
    const runners = createRunnersModule();

    d = await startTestDaemon({
      // Routes only: the reconciler would drive systemd.
      modules: [{ name: runners.name, routes: runners.routes }],
    });
  });

  after(() => d.stop());

  it('lists a pool of a kind this Vespiary does not know, and removes it once stopped', async () => {
    const nodes = await d.services.nodes.list();
    const pool = await d.services.runners.addPool({
      node: nodes[0]?.id ?? '',
      kind: 'claude',
      name: 'future',
      instances: 1,
    });
    // As a newer member of the cluster would have stored it: the service
    // refuses a kind it does not know.
    const db = new DatabaseSync(d.daemon.ctx.paths.db, {
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    db.prepare('UPDATE runner_pools SET kind = ? WHERE id = ?').run(
      'future',
      pool.id
    );
    db.close();

    const listed = await d.adminFetch('/api/v1/runners');
    assert.equal(listed.status, 200);
    const body = await listed.json();
    const future = body.pools.find(
      (/** @type {any} */ item) => item.name === 'future'
    );
    assert.equal(future?.kind, 'future');
    assert.deepEqual(future?.warnings, []);

    const shown = await d.adminFetch('/api/v1/runners/future');
    assert.equal(shown.status, 200);

    const doctor = await d.adminFetch('/api/v1/runners/doctor');
    const checks = await doctor.json();
    const named = checks.checks.find(
      (/** @type {any} */ check) => check.name === 'pool future'
    );
    assert.equal(named?.ok, false);
    assert.match(named?.detail ?? '', /kind future is unknown/);

    const started = await d.adminFetch('/api/v1/runners/future/start', {
      method: 'POST',
      body: {},
    });
    assert.equal(started.status, 400, 'actions need the kind');

    const removed = await d.adminFetch('/api/v1/runners/future', {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
  });
});
