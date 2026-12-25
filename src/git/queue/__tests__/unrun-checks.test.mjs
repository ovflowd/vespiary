import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { processProject } from '../processor.mjs';
import { entriesOf, lab, submitAll } from './queue-lab.mjs';

const missing = `127-${'a'.repeat(64)}`;
const policy = {
  checks: [['npm', 'run', 'format:check']],
  allowBaselineFailures: true,
  gateRepairAttempts: 1,
};

it('never passes a check that could not run, even if the target cannot run it either', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, batchSize: 2, batchWaitSeconds: 0 });
  const { hooks, drain, run } = repo;
  const problem =
    'oxfmt is not installed in the check job. Add an install step before it';
  hooks.check = async () => missing;
  hooks.problem = problem;
  const ids = await submitAll(repo, ['a', 'b']);
  await drain(ids.a);
  await drain(ids.b);
  const entries = await entriesOf(repo);
  for (const id of [ids.a, ids.b]) {
    const { state, reason, gate } = entries.get(id) ?? {};
    assert.equal(state, 'failed');
    assert.match(
      String(reason),
      new RegExp(`Checks could not run\\. ${problem}$`)
    );
    assert.equal(gate, undefined, 'an agent cannot repair this');
  }
  const main = await run('log', '-1', '--format=%s', 'main');
  assert.equal(main, 'target');
});

it('lands work that adds the tool its checks need', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { hooks, drain, run } = repo;
  hooks.check = async ref => {
    const files = await run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? 'ok' : missing;
  };
  const ids = await submitAll(repo, ['a']);
  const { entry } = await drain(ids.a);
  assert.equal(entry.state, 'landed', entry.reason);
});

it('refuses the exit code of a missing command from an older node', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  repo.hooks.check = async () => missing;
  const ids = await submitAll(repo, ['a']);
  const { entry } = await repo.drain(ids.a);
  assert.equal(entry.state, 'failed');
  assert.match(
    String(entry.reason),
    /npm run format:check did not start in the check job/
  );
});

it('repairs work that takes away what a check of the target runs', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p, hooks, run, serve } = repo;
  hooks.check = async ref => {
    const files = await run('ls-tree', '--name-only', ref);
    return files.split('\n').includes('a') ? missing : 'ok';
  };
  hooks.problem =
    'scripts/check.sh does not exist in the check job. Add a step before it that creates the file';
  const ids = await submitAll(repo, ['a']);
  let entry;
  for (let i = 0; i < 8 && entry?.state !== 'repairing'; i++) {
    await processProject(ctx, p);
    const entries = await entriesOf(repo);
    entry = entries.get(ids.a);
    if (entry?.state !== 'repairing') {
      await serve();
    }
  }
  assert.equal(entry?.state, 'repairing', entry?.reason);
  assert.match(
    String(entry.gate?.failure),
    /The target can run checks 1, but this change cannot\. scripts\/check\.sh does not exist in the check job$/
  );
});
