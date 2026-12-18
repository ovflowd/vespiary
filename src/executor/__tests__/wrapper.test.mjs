import assert from 'node:assert/strict';
import { mkdtempDisposable, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';

import { checkOutput } from '../check-output.mjs';
import { readResultFile } from '../wrapper.mjs';

describe('result file', () => {
  it('reads a regular file, capped at what a result keeps', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-result-'));
    const file = join(dir.path, 'result.md');

    await writeFile(file, 'x'.repeat(RESULT_TEXT_MAX * 5));
    const text = await readResultFile(file);

    assert.equal(text.length, RESULT_TEXT_MAX * 4);
    const missing = await readResultFile(join(dir.path, 'missing.md'));

    assert.equal(missing, '');
  });

  it(
    'never follows a symlink the agent left in its place',
    {
      skip: process.platform === 'win32' && 'symlinks need privileges',
    },
    async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-result-'));
      const secret = join(dir.path, 'master.key');
      const file = join(dir.path, 'result.md');

      await writeFile(secret, 'secret');
      await symlink(secret, file);
      const text = await readResultFile(file);

      assert.equal(text, '');
    }
  );
});

it('runs merge checks without an agent and records failed command output', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
  });
  const checks = [
    [process.execPath, '-e', 'console.log("broken");process.exit(1)'],
    [process.execPath, '--version'],
  ];
  const job = await h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Checks',
      prompt: 'Run checks',
      mode: 'ro',
      provider: 'claude',
      metadata: { checks },
    },
    { by: 'merge-queue' }
  );
  await executor.start();
  const done = await waitForState(h.services, job.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.match(done.metadata.mergeReport[0], /^1-[a-f0-9]{64}$/);
  assert.equal(done.metadata.mergeReport[1], 'ok');
});

/** @param {string} name - Failed test
 * @param {number} time - Variable duration */
const result = (name, time) => {
  const report = checkOutput();
  report.output(
    Buffer.from(
      `ℹ fail 1\nℹ duration_ms ${time}\n✖ failing tests:\n\ntest at test.mjs:5:1\n✖ ${name} (${time}ms)\n`
    )
  );
  return report.result(1);
};
it('matches Node failures across timing changes and keeps new test names distinct', () => {
  assert.equal(result('one', 1), result('one', 2));
  assert.notEqual(result('one', 1), result('two', 1));
});
