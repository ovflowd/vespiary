import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { it } from 'node:test';

import { createExecutorHarness } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

import { resetAttempt } from '../job-files.mjs';

it('keeps logs from both failures when an OOM retry reuses the charged attempt count', async () => {
  await using harness = await createExecutorHarness();
  const project = await createProject(harness.services);
  const { queue } = harness.services;
  const job = await queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Build' },
    { by: 'test' }
  );
  const files = harness.paths.job(job.id);
  const logs = [files.output, files.stderr, files.setup];
  await mkdir(files.dir, { recursive: true });

  const first = await queue.lease({ nodeId: 'n1' });
  assert.ok(first);
  for (const log of logs) {
    await writeFile(log, 'retryable failure');
  }
  await queue.fail(job.id, first.leaseToken, {
    error: 'temporary failure',
    retryable: true,
  });
  harness.clock.advance(60_000);

  const second = await queue.lease({ nodeId: 'n1' });
  assert.ok(second);
  await resetAttempt(harness.paths, second);
  for (const log of logs) {
    await writeFile(log, 'OOM failure');
  }
  await queue.fail(job.id, second.leaseToken, {
    error: 'ran out of memory',
    retryable: false,
    memory: { peak: 2 ** 30, oom: true },
  });

  const third = await queue.lease({ nodeId: 'n1' });
  assert.ok(third);
  assert.equal(third.attempts, second.attempts);
  await resetAttempt(harness.paths, third);
  const names = await readdir(files.dir);
  for (const log of logs) {
    const prefix = `${basename(log)}.`;
    const contents = await Promise.all(
      names
        .filter(name => name.startsWith(prefix))
        .map(name => readFile(join(files.dir, name), 'utf8'))
    );
    assert.deepEqual(contents.toSorted(), ['OOM failure', 'retryable failure']);
  }
});
