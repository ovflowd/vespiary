import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeFailure } from '../failure.mjs';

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
