import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, mock } from 'node:test';

/**
 * What would have been signalled. `process.kill` stays replaced for as long as
 * this test process lives: a timer or an exit handler that runs after the test
 * must not reach the system with the group of pid 1, which is every process of
 * the user.
 *
 * @type {[number, string | number | undefined][]}
 */
const signals = [];
process.kill = (target, signal) => {
  signals.push([target, signal]);

  return true;
};

const child = Object.assign(new EventEmitter(), {
  pid: 1,
  stdout: null,
  stderr: null,
});
const spawn = mock.fn(() => child);
mock.module('node:child_process', { namedExports: { spawn } });
const { endCommands, execGroup } = await import('../process-group.mjs');

it('signals no group for a command whose pid is 1', async () => {
  const ended = Promise.withResolvers();
  const options = {
    env: {},
    timeout: 0,
    encoding: /** @type {const} */ ('utf8'),
    maxBuffer: 1024,
    windowsHide: true,
  };
  execGroup('command', [], options, ended.resolve);
  assert.equal(spawn.mock.callCount(), 1);

  await endCommands();
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await ended.promise;

  assert.deepEqual(signals, []);
});
