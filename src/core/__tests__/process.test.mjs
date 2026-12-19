import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { commandFailure, minimalEnv, runCommand } from '../process.mjs';

const node = process.execPath;

describe('runCommand', () => {
  it('collects the output of a command that succeeds', async () => {
    const result = await runCommand(node, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err")',
    ]);
    assert.deepEqual(result, { code: 0, stdout: 'out', stderr: 'err' });
  });

  it('returns the exit code of a command that fails, with no error', async () => {
    const result = await runCommand(node, [
      '-e',
      'process.stderr.write("broken\\n"); process.exit(3)',
    ]);
    assert.deepEqual(result, { code: 3, stdout: '', stderr: 'broken\n' });
    assert.equal(commandFailure(result), 'broken');
  });

  it('reports a broken input pipe even when the child exits successfully', async () => {
    const result = await runCommand(node, ['-e', 'process.exit(0)'], {
      input: 'x'.repeat(4 * 1024 * 1024),
    });
    assert.equal(result.code, null);
    assert.match(String(result.errorCode), /^(EPIPE|ECONNRESET)$/);
  });

  it('reports a command that cannot start as code null with the spawn error', async () => {
    const result = await runCommand('vespiary-no-such-command', []);
    assert.equal(result.code, null);
    assert.equal(result.errorCode, 'ENOENT');
    assert.match(String(result.error), /ENOENT/);
    assert.equal(commandFailure(result), result.error);
  });

  it('reports a command that runs past its timeout as code null', async () => {
    const result = await runCommand(
      node,
      ['-e', 'setTimeout(() => {}, 10_000)'],
      { timeoutMs: 100 }
    );
    assert.equal(result.code, null);
    assert.equal(result.errorCode, 'ETIMEDOUT');
    assert.equal(result.error, 'timed out after 100 ms');
  });

  it('names the exit code when a failing command says nothing', async () => {
    const result = await runCommand(node, ['-e', 'process.exit(2)']);
    assert.equal(commandFailure(result), 'exit code 2');
  });

  it('runs with the minimal environment unless given one', async () => {
    const print = [
      '-e',
      'process.stdout.write(JSON.stringify(Object.keys(process.env)))',
    ];
    process.env.VESPIARY_TEST_SECRET = 'hidden';
    try {
      const inherited = await runCommand(node, print);
      const names = JSON.parse(inherited.stdout);
      assert.equal(names.includes('VESPIARY_TEST_SECRET'), false);
      assert.equal(names.includes('PATH'), true);
      const given = await runCommand(node, print, { env: { ONLY: '1' } });
      // Under c8, child_process itself adds NODE_V8_COVERAGE to every child's
      // environment.
      const givenNames = JSON.parse(given.stdout).filter(
        (/** @type {string} */ name) => name !== 'NODE_V8_COVERAGE'
      );
      assert.deepEqual(givenNames, ['ONLY']);
    } finally {
      delete process.env.VESPIARY_TEST_SECRET;
    }
  });
});

describe('minimalEnv', () => {
  it('keeps locale, paths and proxies, and drops everything else', () => {
    const env = minimalEnv({
      PATH: '/bin',
      LC_ALL: 'C',
      HTTPS_PROXY: 'http://proxy',
      API_TOKEN: 'x',
      EMPTY: undefined,
    });
    assert.deepEqual(env, {
      PATH: '/bin',
      LC_ALL: 'C',
      HTTPS_PROXY: 'http://proxy',
    });
  });
});
