import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { conflict } from '#core/errors.mjs';

import { errorKind, exitKind, metFullDisk } from '../failure-kind.mjs';
import { describeFailure } from '../failure.mjs';
import { JailError } from '../git-jail/index.mjs';
import { git, gitEnvironmentFrom } from '../git.mjs';

/** @import { JobStatus, TrackedJob } from '../types.d.ts' */

/** @param {Partial<JobStatus>} status - How the wrapper says it ended
 * @returns {JobStatus} A whole status */
const ended = status => ({
  exitCode: null,
  signal: null,
  reason: 'exit',
  error: null,
  isError: false,
  sessionId: null,
  resultText: '',
  usage: [],
  startedAt: 0,
  finishedAt: 0,
  ...status,
});

for (const [name, kind, status, failure = {}] of /** @type {const} */ ([
  ['a wrapper without a status', 'process', null],
  [
    'a wrapper the system told to stop',
    'process',
    { reason: 'cancelled', signal: 'SIGTERM' },
  ],
  ['a command killed by its own time limit', undefined, { signal: 'SIGKILL' }],
  [
    'a killed setup command',
    'setup',
    { reason: 'setup-error' },
    { message: 'setup command failed (SIGKILL)' },
  ],
  ['a check over its time limit', 'timeout', { reason: 'timeout' }],
  ['a job over its time limit', 'timeout', null, { stopping: 'timeout' }],
  ['a job paused for too long', 'pressure', null, { stopping: 'memory-pause' }],
  ['a job out of memory', 'memory', null, { resource: 'ran out of memory' }],
  [
    'a job out of tasks',
    'tasks',
    { exitCode: 1 },
    { resource: 'ran out of tasks (limit 9)' },
  ],
  [
    'an output file on a full disk',
    'disk',
    { exitCode: 1 },
    { message: 'could not write output: ENOSPC: no space left on device' },
  ],
  [
    'an install on a full disk',
    'disk',
    { reason: 'setup-error' },
    { message: 'setup command failed (1): No space left on device' },
  ],
  [
    'an install over the limit on file watchers',
    'setup',
    { reason: 'setup-error' },
    {
      message:
        "setup command failed (1): Error: ENOSPC: System limit for number of file watchers reached, watch '/x'\n  code: 'ENOSPC',",
    },
  ],
  ['a command that could not start', 'start', { reason: 'spawn-error' }],
  ['a failed setup command', 'setup', { reason: 'setup-error' }],
  [
    'a failed gate',
    undefined,
    { reason: 'setup-error' },
    { message: 'blocked: gate failing' },
  ],
  ['a failed command', undefined, { exitCode: 1 }],
  ['a crashed command', undefined, { signal: 'SIGSEGV' }],
])) {
  it(`calls ${name} ${kind ?? 'the fault of the work'}`, () => {
    const {
      stopping = null,
      resource = null,
      message = '',
    } = /** @type {{stopping?:TrackedJob['stopping'],resource?:string,message?:string}} */ (
      failure
    );
    const item = /** @type {TrackedJob} */ ({ stopping });
    const written = status && ended(/** @type {Partial<JobStatus>} */ (status));
    assert.equal(exitKind(item, written, { resource, message }), kind);
  });
}

it('calls a job that a restart of its node ended connection', () => {
  const item = /** @type {TrackedJob} */ ({
    stopping: null,
    endedByRestart: true,
  });
  const said = { resource: null, message: '' };
  assert.equal(exitKind(item, null, said), 'connection');
  const oom = { ...said, resource: 'ran out of memory' };
  assert.equal(exitKind(item, null, oom), 'memory');
});

it('names the time limit of a check instead of the signal that ended it', () => {
  const item = /** @type {TrackedJob} */ ({
    stopping: null,
    state: { timeoutMin: 30 },
  });
  const status = ended({ reason: 'timeout', signal: 'SIGTERM' });
  assert.match(describeFailure(item, status, ''), /^timed out after 30 min/);
});

it('tells a Git without an answer from one that refused', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-kind-'));
  const options = { cwd: dir.path, env: gitEnvironmentFrom(process.env) };
  await git(['init', '--quiet'], options);
  const refused = await git(['rev-parse', 'nothing'], options).catch(e => e);
  assert.equal(errorKind(refused), undefined);
  const slow = ['-c', 'alias.wait=!sleep 5', 'wait'];
  const stopped = await git(slow, { ...options, timeoutMs: 50 }).catch(e => e);
  assert.match(stopped.message, /timed out after 50 ms/);
  assert.equal(errorKind(stopped), 'git');
  assert.equal(errorKind(new JailError('bwrap: no')), 'sandbox');
  assert.equal(errorKind(conflict('Conflicts with main')), undefined);
  const full = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
  assert.equal(errorKind(full), 'disk');
});

/**
 * @param {string} folder - Where the check writes
 * @returns {Promise<number>}
 */
const free = async folder => (folder === '/scratch' ? 4096 : 2 ** 40);

it('believes a check about a full disk only if the disk is full', async () => {
  const printed = ['', 'npm error ENOSPC: no space left on device'];
  const folders = ['/checkout', '/scratch'];
  const met = await metFullDisk(printed, folders, free);
  assert.equal(met, true);
  const room = await metFullDisk(printed, folders, async () => 2 ** 40);
  assert.equal(room, false, 'a test can print the same words');
  const silent = await metFullDisk(['', 'not ok'], folders, free);
  assert.equal(silent, false);
  const real = await metFullDisk(printed, [tmpdir(), '/no/such/folder']);
  assert.equal(real, false);
});
