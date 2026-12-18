import assert from 'node:assert/strict';
import { once } from 'node:events';
import { it } from 'node:test';

import { isProcessAlive, listProcesses } from '../proc.mjs';
import { createSupervisor } from '../supervisor.mjs';

it('escalates after the command exits while a descendant holds stdout open', async () => {
  const cancelGraceMs = 150;
  using supervisor = createSupervisor({
    cancelGraceMs,
    stopFile: '/nonexistent-stop-file',
  });
  const descendant = `
    process.on('SIGTERM', () => {});
    const procPid = process.platform === 'linux'
      ? require('node:fs').readlinkSync('/proc/self') : null;
    console.log(JSON.stringify({ pid: process.pid, procPid }));
    setTimeout(() => {}, 1500);
  `;
  const command = `
    require('node:child_process').spawn(process.execPath,
      ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' });
  `;
  const ready = Promise.withResolvers();
  const done = supervisor.run(
    process.execPath,
    ['-e', command],
    { stdio: ['ignore', 'pipe', 'ignore'] },
    child => {
      assert.ok(child.stdout);
      ready.resolve(once(child.stdout, 'data'));
    }
  );
  const [data] = await ready.promise;
  const { pid, procPid } = JSON.parse(String(data));
  const start = performance.now();
  supervisor.stop('cancelled');
  await done;
  const elapsed = performance.now() - start;
  assert.ok(elapsed < cancelGraceMs + 300, `cancel took ${elapsed} ms`);
  if (procPid) {
    const processes = await listProcesses();
    const survivor = processes.find(p => p.pid === Number(procPid));
    assert.ok(!survivor || ['Z', 'X'].includes(survivor.state));
  } else {
    const alive = await isProcessAlive(pid, null);
    assert.equal(alive, false);
  }
});

it('escalates a late cancellation while a descendant holds stdout open', async () => {
  const cancelGraceMs = 150;
  using supervisor = createSupervisor({
    cancelGraceMs,
    stopFile: '/nonexistent-stop-file',
  });
  const exited = Promise.withResolvers();
  const done = supervisor.run(
    '/bin/sh',
    ['-c', "trap '' TERM; sleep 10 2>/dev/null & exit 0"],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    child => {
      child.stdout?.resume();
      child.stderr?.resume();
      exited.resolve(once(child, 'message'));
    }
  );
  const [result] = await exited.promise;
  assert.equal(result.code, 0);
  const start = performance.now();
  setTimeout(() => supervisor.stop('cancelled'), 5);
  const exit = await done;
  assert.deepEqual(exit, result);
  const elapsed = performance.now() - start;
  assert.ok(
    elapsed >= cancelGraceMs && elapsed < cancelGraceMs + 300,
    `late cancel took ${elapsed} ms`
  );
});
