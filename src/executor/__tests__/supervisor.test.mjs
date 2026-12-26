import assert from 'node:assert/strict';
import { once } from 'node:events';
import { it } from 'node:test';

import { isProcessAlive, signalGroup } from '#core/proc.mjs';
import { listProcesses } from '#core/process-tree.mjs';

import { createSupervisor } from '../supervisor.mjs';

const cancelGraceMs = 150;

/** @import {ChildExit} from '../types.d.ts' */
/** @import {ChildProcess} from 'node:child_process' */
/** @import {TestContext} from 'node:test' */
/**
 * Check the leader's IPC messages at the exact grace period boundary.
 *
 * @param {TestContext} t - Test context
 * @param {ReturnType<typeof createSupervisor>} supervisor - Running supervisor
 * @param {ChildProcess} child - Group leader
 * @param {Promise<ChildExit>} done - Supervisor result
 * @returns {Promise<ChildExit>} Exit after escalation
 */
const checkEscalation = async (t, supervisor, child, done) => {
  const send = t.mock.method(child, 'send');
  supervisor.stop('cancelled');
  t.mock.timers.tick(cancelGraceMs - 1);
  assert.deepEqual(
    send.mock.calls.map(call => call.arguments[0]),
    ['SIGTERM']
  );
  t.mock.timers.tick(1);
  assert.deepEqual(
    send.mock.calls.map(call => call.arguments[0]),
    ['SIGTERM', 'SIGKILL']
  );

  // A real deadline catches dropped signals and reaps the group on failure.
  t.mock.timers.reset();
  let expired = false;
  using deadline = setTimeout(() => {
    expired = true;
    signalGroup(child.pid, 'SIGKILL');
  }, 5000);
  const exit = await done;
  assert.ok(!expired, 'descendant survived SIGKILL escalation');
  return exit;
};

it('escalates after the command exits while a descendant holds stdout open', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {ChildProcess | undefined} */
  let leader;
  using supervisor = createSupervisor({
    cancelGraceMs,
    stopFile: '/nonexistent-stop-file',
  });
  const descendant = `
    process.on('SIGTERM', () => {});
    const procPid = process.platform === 'linux'
      ? require('node:fs').readlinkSync('/proc/self') : null;
    console.log(JSON.stringify({ pid: process.pid, procPid }));
    setTimeout(() => {}, 60_000);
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
      leader = child;
      assert.ok(child.stdout);
      ready.resolve(once(child.stdout, 'data'));
    }
  );
  const [data] = await ready.promise;
  const { pid, procPid } = JSON.parse(String(data));
  assert.ok(leader);
  await checkEscalation(t, supervisor, leader, done);
  if (procPid) {
    const processes = await listProcesses();
    const survivor = processes.find(p => p.pid === Number(procPid));
    assert.ok(!survivor || ['Z', 'X'].includes(survivor.state));
  } else {
    const alive = await isProcessAlive(pid, null);
    assert.equal(alive, false);
  }
});

it('escalates a late cancellation while a descendant holds stdout open', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {ChildProcess | undefined} */
  let leader;
  using supervisor = createSupervisor({
    cancelGraceMs,
    stopFile: '/nonexistent-stop-file',
  });
  const exited = Promise.withResolvers();
  const done = supervisor.run(
    '/bin/sh',
    ['-c', "trap '' TERM; sleep 60 2>/dev/null & exit 0"],
    { stdio: ['ignore', 'pipe', 'pipe'] },
    child => {
      leader = child;
      child.stdout?.resume();
      child.stderr?.resume();
      exited.resolve(once(child, 'message'));
    }
  );
  const [result] = await exited.promise;
  assert.equal(result.code, 0);
  assert.ok(leader);
  const exit = await checkEscalation(t, supervisor, leader, done);
  assert.deepEqual(exit, result);
});
