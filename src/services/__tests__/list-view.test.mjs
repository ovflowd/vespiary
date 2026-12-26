import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { seedScale } from '#test/scale.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { approvalEffect } from '#web/lib/approvals.mjs';

import { viewApprovals, viewJobs } from '../list-view.mjs';

/**
 * The bytes of a list's JSON.
 *
 * @param {unknown} rows - The rows
 * @returns {number} Bytes
 */
const size = rows => Buffer.byteLength(JSON.stringify(rows));

/** CPU milliseconds of this thread while a task runs.
 * @param {() => Promise<unknown>} task - The work
 * @returns {Promise<number>}
 */
const cpuMs = async task => {
  const start = process.threadCpuUsage();
  await task();
  const { user, system } = process.threadCpuUsage(start);

  return (user + system) / 1000;
};

describe('lists of an owner with a long history', async () => {
  const t = await createTestServices();
  const project = await createProject(t.services);
  await seedScale(t.store, { projectId: project.id, now: t.clock.now() });

  it('a row of jobs has what the list shows, within a budget', async () => {
    const { jobs, total } = await t.services.jobs.page({ limit: 50 });
    const reviewed = await t.services.jobs.page({
      limit: 50,
      state: ['succeeded'],
    });
    const rows = viewJobs([...jobs, ...reviewed.jobs], 'summary');

    assert.ok(total > 1_500);
    assert.ok(size(rows) < rows.length * 1536, `${size(rows)} bytes`);
    assert.ok(size(rows) * 4 < size([...jobs, ...reviewed.jobs]));

    for (const row of rows) {
      for (const heavy of ['prompt', 'resultSummary', 'error', 'relatedJobs']) {
        assert.ok(!(heavy in row), heavy);
      }
      assert.ok(row.title && row.state && row.provider);
    }

    const work = rows.find(row => row.autopilot?.root === row.id);
    assert.ok(work);
    assert.equal(work.metadata.pushed, true);
    assert.equal(work.metadata.diffStat, undefined);
    assert.equal(work.autopilot?.status, 'approved');
    assert.deepEqual(work.autopilot?.counts, [1, 1, 1]);
    assert.ok(!('history' in (work.autopilot ?? {})));
  });

  it('a row of approvals keeps its choices and names what it left out', async () => {
    const approvals = await t.services.approvals.list({
      state: 'pending',
      limit: 50,
    });
    const rows = viewApprovals(approvals, 'summary');

    assert.equal(rows.length, 50);
    assert.ok(size(rows) < 60 * 1024, `${size(rows)} bytes`);
    assert.ok(size(rows) * 10 < size(approvals));
    assert.deepEqual(/** @type {{ omitted?: string[] }} */ (rows[0]).omitted, [
      'report',
      'minors',
      'rounds',
    ]);
    assert.deepEqual(Object.keys(rows[0]?.detail ?? {}), ['head', 'choices']);
    assert.ok(approvals[0]?.detail.report, 'the approval itself is untouched');
  });

  it('is the whole row unless a summary is asked for', async () => {
    const jobs = await t.services.jobs.list({ limit: 1 });
    const approvals = await t.services.approvals.list({ limit: 1 });

    assert.equal(viewJobs(jobs, undefined), jobs);
    assert.equal(viewApprovals(approvals, 'full'), approvals);
  });

  it('polls that run every few seconds stay cheap', async () => {
    const { jobs } = t.services;
    const polls = {
      finished: () => jobs.notices({ projectIds: null, finished: true }),
      failed: () => jobs.notices({ projectIds: null }),
      unacked: () => jobs.unacked({ limit: 50 }),
    };

    for (const [name, poll] of Object.entries(polls)) {
      await poll();
      const spent = await cpuMs(poll);
      // Finding parents by project took 700 ms at this size.
      assert.ok(spent < 200, `${name} took ${spent} ms of CPU`);
    }
  });

  it('keeps a small detail as it is', () => {
    const approval = /** @type {any} */ ({
      detail: {
        node: 'n_1',
        packages: Array.from({ length: 80 }, (_, i) => ({ name: `pkg-${i}` })),
      },
    });

    assert.deepEqual(viewApprovals([approval], 'summary'), [approval]);
  });

  it('keeps what says what approving does, however long it is', () => {
    const path = 'nested/'.repeat(80);
    const approval = /** @type {any} */ ({
      kind: 'node.files.fetch',
      requestedBy: 'agent:demo',
      detail: { root: 'work', path, note: path },
    });
    const [row] = viewApprovals([approval], 'summary');

    assert.deepEqual(/** @type {any} */ (row).omitted, ['note']);
    assert.deepEqual(
      approvalEffect(/** @type {any} */ (row)),
      approvalEffect(approval)
    );
  });

  it('cleans up', () => t.cleanup());
});
