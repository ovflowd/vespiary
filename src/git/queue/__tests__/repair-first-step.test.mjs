import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { digest } from '../policy.mjs';
import { setup } from './train-fixture.mjs';

/** @param {string} model - Reported model
 * @returns {Record<string,string>} Metadata of an agent job */
const used = model => ({ model, repairModel: model });

it('asks a person when a satellite ran only the first integration of a repair', async () => {
  await using t = await createTestServices();
  const repo = await setup(t, {
    approvalMode: 'standing',
    checks: [['npm', 'test']],
    repairModels: ['claude:sonnet', 'claude:opus'],
  });
  const { ctx, p, add, run, step, moved, head, source } = repo;
  const { queue, nodes } = t.services;
  for (const id of ['n_sat', 'n_other']) {
    await nodes.register({
      id,
      name: id,
      role: 'satellite',
      version: '1',
      capabilities: ['agents'],
    });
  }

  /** @param {string} nodeId - Node that takes the next job
   * @param {string} resultSummary - What it answers
   * @param {Record<string,unknown>} metadata - What it reports */
  const finish = async (nodeId, resultSummary, metadata) => {
    const satellite = nodeId === 'hub' ? {} : { noFileProjects: true };
    const job = await queue.lease({ nodeId, ...satellite });
    assert.ok(job);
    await queue.complete(job.id, String(job.leaseToken), {
      resultSummary,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  };

  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  await add();
  await run('branch', '-f', 'main', moved);
  await step();
  const hunk = {
    path: 'a',
    before: '',
    after: '',
    main: 'one',
    incoming: 'two',
  };
  const replay = { files: ['a'], intent: 'both', hunks: [hunk] };
  await finish('n_sat', 'INTEGRATED', {
    baseCommit: moved,
    committed: false,
    replay,
  });
  await step();
  await finish('hub', '["one two"]', used('claude-sonnet-4-6'));
  await step();
  await finish('hub', 'INTEGRATED', {
    baseCommit: moved,
    commit: head,
    committed: true,
    pushed: true,
    commits: 1,
    mergeBranch: 'candidate',
    replay: {
      ...replay,
      hunks: [{ ...hunk, resolution: 'one two' }],
      comparison: 'combined',
      equivalent: false,
    },
  });
  await step();
  await finish('hub', 'APPROVED', used('claude-opus-4-6'));
  await step();
  await step();
  await finish('hub', '', { baseCommit: head, mergeReport: ['ok'] });

  const entry = await step();

  assert.notEqual(entry.state, 'landed');
  assert.match(String(entry.reason), /A satellite took part/u);
});
