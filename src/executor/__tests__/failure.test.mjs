import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  describeFailure,
  failureLog,
  providerBroken,
  providerLimit,
} from '../failure.mjs';

/** @import { JobStatus, TrackedJob } from '../types.d.ts' */

/**
 * @param {Partial<TrackedJob>} [overrides]
 * @returns {TrackedJob}
 */
const item = (overrides = {}) =>
  /** @type {TrackedJob} */ ({
    stopping: null,
    state: { timeoutMin: 30 },
    ...overrides,
  });

/**
 * @param {Partial<JobStatus>} overrides
 * @returns {JobStatus}
 */
const status = overrides => ({
  exitCode: 1,
  signal: null,
  reason: 'exit',
  error: null,
  isError: false,
  sessionId: null,
  resultText: '',
  usage: [],
  startedAt: 0,
  finishedAt: 0,
  ...overrides,
});

describe('describeFailure', () => {
  it('removes spaced URL credentials from status and stderr', () => {
    const url = 'https://user@example.org:dummy @secret@primary.example.com/x';
    const failure = describeFailure(item(), status({ error: url }), url);
    assert.equal(
      failure,
      'exit code 1: https://primary.example.com/x: https://primary.example.com/x'
    );
  });

  it('names the timeout before anything the agent said', () => {
    const failure = describeFailure(
      item({ stopping: 'timeout' }),
      status({ error: 'boom' }),
      'tail'
    );
    assert.equal(failure, 'timed out after 30 min (swarm.jobTimeoutMin)');
  });

  it('explains a wrapper that died without a status, with the last stderr lines', () => {
    const stderr = ['one', 'two', 'three', 'four', 'five', 'six', ''].join(
      '\n'
    );
    assert.equal(
      describeFailure(item(), null, stderr),
      'the agent process died without writing a status (crash, OOM or reboot): two\nthree\nfour\nfive\nsix'
    );
  });

  it('reports spawn and setup errors as the wrapper wrote them', () => {
    assert.equal(
      describeFailure(
        item(),
        status({ reason: 'spawn-error', error: 'ENOENT' }),
        'ignored'
      ),
      'ENOENT'
    );
    assert.equal(
      describeFailure(item(), status({ reason: 'setup-error' }), 'npm ERR!'),
      'the setup command failed: npm ERR!'
    );
    assert.equal(
      describeFailure(
        item(),
        status({ reason: 'setup-error', error: 'setup command failed (1)' }),
        '[vespiary] setup: npm ci\nnpm ERR! missing lockfile\n[vespiary] setup exited with code 1 after 0.4 s\n'
      ),
      'setup command failed (1): npm ERR! missing lockfile'
    );
  });

  it('joins what the exit tells: reported error, exit code, signal, error and stderr', () => {
    const failure = describeFailure(
      item(),
      status({ isError: true, exitCode: 2, signal: 'SIGKILL', error: 'oops' }),
      'last line\n'
    );
    assert.equal(
      failure,
      'the agent reported an error: exit code 2: killed by SIGKILL: oops: last line'
    );
  });

  it('falls back to a generic failure when the exit tells nothing', () => {
    assert.equal(
      describeFailure(item(), status({ exitCode: 0 }), ''),
      'the agent failed'
    );
  });
});

/**
 * @param {string | null} setup - The setup log, or null for none
 * @param {JobStatus | null} jobStatus
 * @returns {Promise<string>}
 */
const quoted = async (setup, jobStatus) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-failure-'));
  const files = {
    setup: join(dir.path, 'setup.log'),
    stderr: join(dir.path, 'stderr.log'),
  };
  await writeFile(files.stderr, 'agent said\n');
  if (setup !== null) {
    await writeFile(files.setup, setup);
  }
  const { text } = await failureLog(files, jobStatus);

  return text;
};

describe('failureLog', () => {
  it('quotes the setup log when setup failed', async () => {
    const text = await quoted(
      '[vespiary] setup: pnpm i\nERR_PNPM\n[vespiary] setup exited with code 1 after 2.0 s\n',
      status({ reason: 'setup-error' })
    );
    assert.match(text, /ERR_PNPM/);
  });

  it('quotes the setup log when the wrapper died during setup', async () => {
    const text = await quoted(
      '[vespiary] setup: pnpm i\nProgress: 40%\n',
      null
    );
    assert.match(text, /Progress: 40%/);
  });

  it('quotes stderr when the wrapper died after setup finished', async () => {
    const text = await quoted(
      '[vespiary] setup: pnpm i\n[vespiary] setup exited with code 0 after 2.0 s\n',
      null
    );
    assert.equal(text, 'agent said\n');
  });

  it('quotes stderr when no setup ran', async () => {
    const text = await quoted(null, null);
    assert.equal(text, 'agent said\n');
  });
});

describe('provider verification after failure', () => {
  it('gives authentication errors precedence in either order', () => {
    const failed = status({});
    const rate = '429 Too Many Requests';
    for (const auth of [
      '401 invalid API key',
      '403',
      'not logged in',
      'expired token',
    ]) {
      for (const output of [`${rate}\n${auth}`, `${auth}\n${rate}`]) {
        const limit = providerLimit(failed, output, 0);
        assert.equal(limit, null);
        assert.equal(providerBroken(failed, output, limit), true);
      }
    }
  });

  it('distinguishes broken credentials and CLIs from temporary failures', () => {
    const failed = status({});
    for (const output of [
      'weekly limit',
      'quota exceeded',
      '429 Too Many Requests',
      'overloaded',
      'service unavailable',
      'job failed',
    ]) {
      const limit = providerLimit(failed, output, 0);
      assert.equal(providerBroken(failed, output, limit), false, output);
    }
    for (const output of [
      'Authentication failed',
      'unknown model',
      'segmentation fault',
    ]) {
      assert.equal(providerBroken(failed, output, null), true, output);
    }
    const missing = status({ reason: 'spawn-error' });
    assert.equal(
      providerBroken(missing, 'ENOENT', providerLimit(missing, 'ENOENT', 0)),
      true
    );
  });
});
