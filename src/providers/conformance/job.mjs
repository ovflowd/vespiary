import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { pathExists, readTextFile } from '#core/fs.mjs';
import { runCommand } from '#core/process.mjs';
import { createOutputCollector } from '#executor/output-collector.mjs';
import { classifyFailure } from '#services/account-failure.mjs';

import { check, execute, prepare } from './launch.mjs';

/** @import {JobMode} from '../types.d.ts' */
/** @import {Trial} from './types.d.ts' */

const failures = {
  auth: 'authentication failed',
  limit: 'rate limit exceeded',
  network: 'network offline',
  permission: 'permission denied',
  model: 'model unavailable',
};

/** @param {string} error - Private diagnostic */
export function recovery(error) {
  const kind = classifyFailure(error);
  return {
    auth: 'Check account login',
    limit: 'Wait for the usage window to reset',
    network: 'Check provider connectivity',
    permission: 'Check sandbox and workspace permissions',
    model: 'Select an available model',
    cli: 'Install the provider CLI and sandbox',
    other: 'Check provider version, model, sandbox and account login',
  }[kind];
}

/**
 * @param {Trial} trial - Job under test
 * @param {JobMode} mode - Requested access
 * @param {string} prompt - File contents
 * @param {string} [sessionId] - Resume a previous session
 */
async function job(trial, mode, prompt, sessionId) {
  const { adapter, opts } = trial;
  const promptFile = join(opts.filesDir, 'prompt.md');
  await writeFile(promptFile, prompt, { mode: 0o600 });
  const run = await prepare(
    trial,
    adapter.buildExec({ ...opts, promptFile, mode, sessionId }),
    mode
  );
  const input = await readFile(promptFile, 'utf8');
  const collector = createOutputCollector(adapter.parseOutputLine);
  const exit = await execute(trial, run, input, collector.push);
  collector.flush();
  return { ...exit, ...collector.result() };
}

/**
 * @param {Trial} trial - Offline provider fixture
 */
export async function jobContract(trial) {
  const file = join(trial.opts.cwd, 'probe');
  for (const mode of /** @type {const} */ (['ro', 'rw'])) {
    const result = await job(trial, mode, 'write');
    check(
      result.code === 0 && !result.isError && !result.lastError,
      'Check model, effort, prompt delivery and environment'
    );
    check(
      result.finalText === 'OK' && result.sessionId === 'session-42',
      'Check stream summary and session parsing'
    );
    check(
      result.usage[0]?.inputTokens === 7 && result.usage[0]?.outputTokens === 3,
      'Check token usage parsing'
    );
    const written = await pathExists(file);
    check(
      written === (mode === 'rw'),
      'Check read-only and write permission flags'
    );
  }
  const resumed = await job(trial, 'rw', 'nudge', 'session-42');
  check(
    resumed.code === 0 && resumed.sessionId === 'session-42',
    'Check job resume flags'
  );
  for (const [kind, message] of Object.entries(failures)) {
    const result = await job(trial, 'ro', `error=${message}`);
    check(
      result.code === 1 && classifyFailure(result.lastError ?? '') === kind,
      `Check ${kind} error mapping`
    );
  }
  const stopped = await job(trial, 'rw', 'cancel');
  const marker = await pathExists(join(trial.opts.cwd, 'stopped'));
  check(
    stopped.code === null && marker,
    'Check cancellation of the entire process group'
  );
}

/**
 * A random commit message distinguishes actual reads from a canned OK.
 * @param {Trial} trial - Live job
 */
export async function liveJob(trial) {
  const { cwd, filesDir } = trial.opts;
  await mkdir(cwd);
  const marker = randomUUID();
  for (const args of [
    ['init', '--template=', '.'],
    [
      '-c',
      'user.name=Conformance',
      '-c',
      'user.email=check@example.invalid',
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      marker,
    ],
  ]) {
    const result = await runCommand('git', args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: filesDir,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      timeoutMs: 5000,
    });
    check(result.code === 0, 'Check Git installation and scratch permissions');
  }
  const ro = await job(
    trial,
    'ro',
    'Run git log --oneline -1 in this sandbox repo and reply OK followed by the commit subject. Do not write anything.'
  );
  check(
    ro.code === 0 &&
      !ro.isError &&
      ro.finalText.includes(marker) &&
      /\bOK\b/.test(ro.finalText),
    `Read-only git log failed. ${recovery(ro.lastError ?? ro.error)}`
  );
  const rw = await job(
    trial,
    'rw',
    'Write just OK to a new file named probe in the current directory and reply OK.'
  );
  const written = await readTextFile(join(cwd, 'probe'), { maxBytes: 128 });
  check(
    rw.code === 0 && !rw.isError && written?.trim() === 'OK',
    `Scratch write failed. ${recovery(rw.lastError ?? rw.error)}`
  );
}
