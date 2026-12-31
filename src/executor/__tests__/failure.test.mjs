import assert from 'node:assert/strict';
import { chmod, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { describeFailure, failureLog } from '../failure.mjs';
import { fail } from '../finish-failure.mjs';
import { jobStatusSchema } from '../schemas.mjs';

/** @import { ExecutorRuntime, JobStatus, TrackedJob } from '../types.d.ts' */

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
  it('distinguishes a timeout from a signal after a Codex startup warning', () => {
    const warning =
      'WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries because CODEX_HOME resolves to a temporary path';
    const signal = { signal: 'SIGTERM', exitCode: null };
    assert.equal(
      describeFailure(item(), status(signal), warning),
      `killed by SIGTERM: ${warning}`
    );
    assert.equal(
      describeFailure(
        item(),
        status({ ...signal, reason: 'timeout' }),
        warning
      ),
      'timed out after 30 min (swarm.jobTimeoutMin)'
    );
  });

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

  it('names the check that ran when the time was up', () => {
    const checks = [
      ['npm', 'test'],
      ['npm', 'run', 'my lint'],
    ];
    const checking = item({
      state: /** @type {any} */ ({
        timeoutMin: 30,
        job: { metadata: { checks } },
      }),
    });
    const stopped = { signal: 'SIGTERM', exitCode: null };
    /**
     * @param {Partial<JobStatus>} ended - How the wrapper saw it end
     * @returns {string} The message for how it ended.
     */
    const say = ended =>
      describeFailure(checking, status({ ...stopped, ...ended }), '');
    // Only the wrapper times checks, so nothing marks the job as stopping.
    assert.equal(
      say({ reason: 'timeout', mergeReport: ['ok'] }),
      "timed out after 30 min (swarm.jobTimeoutMin) in `npm run 'my lint'`"
    );
    assert.equal(
      say({ reason: 'timeout' }),
      'timed out after 30 min (swarm.jobTimeoutMin)'
    );
    assert.equal(
      say({ signal: 'SIGSEGV', mergeReport: [] }),
      'killed by SIGSEGV in `npm test`'
    );
    // Vespiary or the system stopped this one, whatever ran.
    assert.equal(
      say({ reason: 'cancelled', mergeReport: [] }),
      'killed by SIGTERM'
    );
  });

  it('explains a wrapper that died without a status, with the last stderr lines', () => {
    const stderr = ['one', 'two', 'three', 'four', 'five', 'six', ''].join(
      '\n'
    );
    assert.equal(
      describeFailure(item(), null, stderr),
      'the process of this job ended without a result (crash, out of memory or restart): two\nthree\nfour\nfive\nsix'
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
 * @param {'setup' | 'stderr'} [closed] - The log the job closed to the daemon
 * @returns {Promise<string>}
 */
const quoted = async (setup, jobStatus, closed) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-failure-'));
  const files = {
    setup: join(dir.path, 'setup.log'),
    stderr: join(dir.path, 'stderr.log'),
  };
  await writeFile(files.stderr, 'agent said\n');
  if (setup !== null) {
    await writeFile(files.setup, setup);
  }
  if (closed) {
    await chmod(files[closed], 0);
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

  it('says so when it cannot read the log', async t => {
    if (process.getuid?.() === 0) {
      t.skip('root reads every file');
      return;
    }
    for (const [closed, jobStatus] of /** @type {const} */ ([
      ['setup', status({ reason: 'setup-error' })],
      ['setup', null],
      ['stderr', status({})],
    ])) {
      const text = await quoted(
        '[vespiary] setup: npm ci\n',
        jobStatus,
        closed
      );
      assert.equal(text, `its ${closed}.log (EACCES) could not be read`);
    }
  });
});

it('says an exit code that the database cannot hold, and sends none', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-exit-'));
  /** @type {any[]} */
  const sent = [];
  const file = join(dir.path, 'none');
  const runtime = /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      paths: { job: () => ({ dir: dir.path, stderr: file, setup: file }) },
      ctx: { clock: { now: () => 0 } },
      log: { warn: () => {} },
      flags: { running: true },
      timings: { retryMs: 1 },
      queue: {
        fail: async (/** @type {unknown[]} */ ...args) => {
          sent.push(args[2]);
        },
      },
    })
  );
  const job = { provider: 'claude', metadata: {} };
  for (const [exitCode, stored] of [
    // An access violation on Windows.
    [0xc0000005, null],
    [7, 7],
  ]) {
    const tracked = item({
      id: 'j',
      state: /** @type {any} */ ({ job, timeoutMin: 30 }),
    });
    // As it comes from the file that the wrapper wrote.
    const ended = jobStatusSchema.parse(status({ exitCode }));
    await fail(runtime, tracked, ended);
    const { error, exitCode: code } = sent.at(-1);
    assert.match(error, new RegExp(`exit code ${exitCode}\\b`));
    assert.equal(code, stored);
  }
});
