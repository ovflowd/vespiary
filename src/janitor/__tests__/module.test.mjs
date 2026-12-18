import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createJanitorModule, recordPass } from '../index.mjs';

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

/**
 * Records a pass's report and hands back what was recorded.
 *
 * @param {Record<string, any>} report
 */
const recorded = async report => {
  /** @type {unknown[][]} */
  const calls = [];
  const ctx = /** @type {any} */ ({
    nodeId: 'n1',
    services: {
      logs: {
        /** @param {unknown[]} args */
        record: async (...args) => {
          calls.push(args);
        },
      },
    },
  });

  await recordPass(
    ctx,
    /** @type {any} */ ({
      apply: true,
      pruned: null,
      actions: [],
      reclaimableBytes: 0,
      ...report,
    })
  );

  return calls;
};

describe('janitor passes in the log', () => {
  it('records an applied pass that deleted rows or files', async () => {
    const rows = await recorded({
      pruned: { events: 3, samples: 0, audit: null },
      actions: [{ what: 'events', done: true }],
    });
    assert.deepEqual(rows, [
      [
        'janitor.pass',
        {
          subject: { kind: 'node', id: 'n1' },
          data: {
            pruned: { events: 3, samples: 0, audit: null },
            actions: 0,
            freedBytes: 0,
          },
        },
      ],
    ]);

    const files = await recorded({
      actions: [{ what: 'worktree', done: true }],
      reclaimableBytes: 2048,
    });
    assert.equal(files.length, 1);
  });

  it('warns instead of failing the pass when the entry cannot be written', async () => {
    /** @type {unknown[]} */
    const warnings = [];
    const ctx = /** @type {any} */ ({
      nodeId: 'n1',
      log: {
        /** @param {unknown[]} args */
        warn: (...args) => warnings.push(args),
      },
      services: {
        logs: {
          record: async () => {
            throw new Error('store down');
          },
        },
      },
    });

    await recordPass(
      ctx,
      /** @type {any} */ ({
        apply: true,
        pruned: { events: 1 },
        actions: [],
        reclaimableBytes: 0,
      })
    );

    assert.equal(warnings.length, 1);
  });

  it('records nothing for a dry run or a pass that deleted nothing', async () => {
    const dry = await recorded({
      apply: false,
      actions: [{ what: 'worktree', done: false }],
    });
    const idle = await recorded({
      pruned: { events: 0, samples: 0, audit: 0 },
      actions: [{ what: 'events', done: true }],
    });

    assert.deepEqual([...dry, ...idle], []);
  });
});
