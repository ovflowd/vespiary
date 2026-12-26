import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { describe, it } from 'node:test';

import { commandFailure, minimalEnv, runCommand } from '../process.mjs';

/** @import { ChildProcess } from 'node:child_process' */

const node = process.execPath;

/**
 * Inject a write error on the actual child without racing pipe capacity.
 *
 * @param {string} code - The simulated errno
 * @param {string} script - Child program
 * @returns {ReturnType<typeof runCommand>} The command outcome
 */
function withInputFailure(code, script) {
  const children = channel('child_process');
  /** @param {unknown} message */
  const inject = message => {
    const { process: child } = /** @type {{ process: ChildProcess }} */ (
      message
    );
    child.once('spawn', () => {
      child.stdin?.emit(
        'error',
        Object.assign(new Error('secret-canary'), { code })
      );
    });
  };
  children.subscribe(inject);
  try {
    return runCommand(node, ['-e', script], { input: 'secret-canary' });
  } finally {
    children.unsubscribe(inject);
  }
}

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

  for (const code of ['EPIPE', 'ECONNRESET']) {
    it(`reports ${code} even when the child exits successfully`, async () => {
      const result = await withInputFailure(code, 'process.exit(0)');
      assert.equal(result.code, null);
      assert.equal(result.errorCode, code);
      assert.equal(commandFailure(result), `input delivery failed: ${code}`);
    });
  }

  it('keeps echoed input out of diagnostics on EPIPE and SIGTERM', async () => {
    const result = await withInputFailure(
      'EPIPE',
      `
      process.stdin.once('data', chunk => {
        process.stderr.write(chunk, () => process.kill(process.pid, 'SIGTERM'));
      });
    `
    );
    assert.equal(result.code, null);
    assert.equal(result.errorCode, 'EPIPE');
    assert.equal(
      commandFailure(result),
      'input delivery failed: EPIPE (SIGTERM)'
    );
    assert.doesNotMatch(JSON.stringify(result), /secret-canary/);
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
  it('keeps locale, paths and proxies, drops everything else, and shows Git the real commits', () => {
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
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_GRAFT_FILE: '/dev/null/none',
    });
  });
});
