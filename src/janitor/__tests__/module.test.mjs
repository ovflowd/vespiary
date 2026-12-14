import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createJanitorModule } from '../index.mjs';

describe('janitor module', () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;
  let usedPct = 50;

  before(async () => {
    const module = createJanitorModule({
      intervalMs: 0,
      deps: {
        busyPaths: async () => new Set(),
        diskUsage: async () => ({ usedPct, freeBytes: 1e9 }),
      },
    });
    daemon = await startTestDaemon({ modules: [module] });
  });

  after(async () => {
    await daemon.stop();
  });

  it('has no report before the first pass', async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/report');
    const body = await response.json();
    assert.deepEqual(body, { report: null });
  });

  it('runs a dry pass on request without auditing it, and serves it as the last report', async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: {},
    });
    assert.equal(response.status, 200);
    /** @type {any} */
    const { report } = await response.json();
    assert.equal(report.apply, false);
    assert.equal(report.level, 'normal');
    const last = await daemon.adminFetch('/api/v1/janitor/report');
    /** @type {any} */
    const body = await last.json();
    assert.equal(body.report.at, report.at);
    const audits = await daemon.services.audit.list({ action: 'janitor.run' });
    assert.equal(audits.length, 0);
  });

  it('audits an applied pass and raises a disk alert under pressure, once per cooldown', async () => {
    usedPct = 92;
    const first = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { apply: true },
    });
    /** @type {any} */
    const { report } = await first.json();
    assert.equal(report.level, 'critical');
    await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { apply: true },
    });
    const alerts = await daemon.services.eventsLog.list({ types: ['alert'] });
    assert.equal(alerts.filter(event => event.data.kind === 'disk').length, 1);
    assert.equal(alerts[0]?.data.level, 'error');
    const audits = await daemon.services.audit.list({ action: 'janitor.run' });
    assert.equal(audits.length, 2);
  });

  it('validates the request body', async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { force: true },
    });
    assert.equal(response.status, 400);
  });

  it('is admin-only for runs', async () => {
    const { token } = await daemon.services.tokens.create({
      label: 'obs',
      role: 'observer',
    });
    const read = await daemon.httpFetch('/api/v1/janitor/report', { token });
    assert.equal(read.status, 200);
    const run = await daemon.httpFetch('/api/v1/janitor/run', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(run.status, 403);
  });
});
