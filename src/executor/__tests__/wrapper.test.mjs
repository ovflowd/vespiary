import assert from 'node:assert/strict';
import promises, {
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { shellJoin } from '#core/shell.mjs';
import { fingerprint, reportedModel } from '#git/queue/repair-policy.mjs';
import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { checkOutput } from '../check-output.mjs';
import { ACCOUNT_DIR, FIX_ACCOUNT_DIR, LAUNCH_FILE } from '../constants.mjs';
import { exitKind } from '../failure-kind.mjs';
import { describeFailure } from '../failure.mjs';
import { clearScratch } from '../job-files.mjs';
import { setupSpec } from '../launch-files.mjs';
import { readResultFile, runExecWrapper } from '../wrapper.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';

/** A run whose usage names no model. */
const UNNAMED_STREAM = [
  {
    type: 'assistant',
    message: {
      id: 'msg_1',
      content: [{ type: 'text', text: 'Working.' }],
      usage: { input_tokens: 10, output_tokens: 4 },
    },
  },
  { type: 'result', subtype: 'success', is_error: false, result: 'Done.' },
]
  .map(line => JSON.stringify(line))
  .join('\n');

/** A run in which a helper model of the CLI reports usage of its own. */
const HELPED_STREAM = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Done.',
  modelUsage: {
    'claude-haiku-4-5': { inputTokens: 5, outputTokens: 2 },
    'claude-sonnet-5': { inputTokens: 10, outputTokens: 40 },
  },
});

it('preserves the shared commit message while clearing scratch', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-message-'));
  const message = join(dir.path, 'commit-message');
  const other = join(dir.path, 'other');
  await writeFile(message, 'Subject', { mode: 0o600 });
  await writeFile(other, 'discard');
  await clearScratch(dir.path);
  const saved = await readResultFile(message);
  const discarded = await readResultFile(other);
  assert.equal(saved, 'Subject');
  assert.equal(discarded, '');
});

it('gives the agent a short private directory for sockets and removes it', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-long-'));
  const home = join(dir.path, 'x'.repeat(100));
  const jobId = 'socket';
  const files = createPaths(home).job(jobId);
  await mkdir(files.scratch, { recursive: true });
  const agent = `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const { TMPDIR, TMP, TEMP, TMUX_TMPDIR } = process.env;
    for (const path of [TMP, TEMP, TMUX_TMPDIR]) assert.equal(path, TMPDIR);
    assert.deepEqual(process.argv.slice(1), ['--add-dir', process.env.HOME, '--add-dir', TMPDIR]);
    assert.equal(fs.realpathSync(TMPDIR), TMPDIR);
    assert.equal(fs.statSync(TMPDIR).mode & 0o777, 0o700);
    const socket = require('node:net').createServer();
    const profile = fs.mkdtempSync(TMPDIR + '/.org.chromium.Chromium.');
    socket.listen(profile + '/SingletonSocket', () => {
      fs.writeFileSync('observed', TMPDIR);
      socket.close();
    });
  `;
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: process.execPath,
    args: ['-e', agent, '--', '--add-dir', files.scratch],
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 10000,
  });
  const code = await runExecWrapper({
    home,
    jobId,
    env: { HOME: files.scratch, TMPDIR: files.scratch },
  });
  const stderr = await promises.readFile(files.stderr, 'utf8');
  assert.equal(code, 0, stderr);
  const observed = await promises.readFile(join(home, 'observed'), 'utf8');
  assert.ok(Buffer.byteLength(observed) <= 32, observed);
  await assert.rejects(stat(observed), { code: 'ENOENT' });
});

for (const kind of ['agent', 'project setup', 'merge check', 'integration']) {
  it(
    `handles unavailable system temp directories for ${kind}`,
    { skip: process.platform === 'win32' && 'uses POSIX temporary paths' },
    async t => {
      await using fixture = await mkdtempDisposable(
        join(tmpdir(), 'vsp-fallback-')
      );
      const home = await realpath(fixture.path);
      const jobId = 'fallback';
      const files = createPaths(home).job(jobId);
      await mkdir(files.scratch, { recursive: true, mode: 0o700 });
      const script = [
        "const fs = require('node:fs');",
        "const assert = require('node:assert/strict');",
        'const { TMPDIR, TMP, TEMP, TMUX_TMPDIR } = process.env;',
        'for (const path of [TMP, TEMP, TMUX_TMPDIR]) assert.equal(path, TMPDIR);',
        "fs.writeFileSync(TMPDIR + '/probe', 'writable');",
        `fs.writeFileSync(${JSON.stringify(kind)}, TMPDIR);`,
      ].join(' ');
      const command = [process.execPath, '-e', script];
      await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
        version: 1,
        jobId,
        attempt: 'first',
        provider: 'claude',
        parser: 'claude',
        model: null,
        command: kind === 'agent' ? process.execPath : '/bin/true',
        args: kind === 'agent' ? command.slice(1) : [],
        cwd: home,
        stdin: 'ignore',
        timeoutMs: 10_000,
        ...(kind === 'project setup'
          ? {
              setup: {
                command: shellJoin(command),
                timeoutMs: 10_000,
                env: [],
              },
            }
          : {}),
        ...(kind === 'merge check' ? { checks: [command] } : {}),
        ...(kind === 'integration'
          ? { checks: [], queueIntegration: true }
          : {}),
      });

      const access = promises.access;
      /** @type {typeof access} */
      const refuseSystemWrites = async (path, mode = 0) => {
        if (
          [
            '/tmp',
            '/var/tmp',
            '/private/tmp',
            '/private/var/tmp',
            '/dev/shm',
          ].includes(String(path)) &&
          (mode & promises.constants.W_OK) !== 0
        ) {
          throw new Error('system temp is read-only');
        }
        await access(path, mode);
      };
      const denied = t.mock.method(promises, 'access', refuseSystemWrites);
      const allocate = t.mock.method(promises, 'mkdtemp');
      syncBuiltinESMExports();
      restoreBuiltinsAfter(t);

      const code = await runExecWrapper({ home, jobId, env: {} });
      const status = await readJson(files.status, null);
      assert.equal(code, 0, JSON.stringify(status));
      if (kind === 'integration') {
        assert.ok(
          denied.mock.calls.every(
            ({ arguments: [, mode] }) =>
              ((mode ?? 0) & promises.constants.W_OK) === 0
          )
        );
        assert.equal(allocate.mock.calls.length, 0);
        return;
      }
      const observed = await promises.readFile(join(home, kind), 'utf8');
      assert.ok(observed.startsWith(join(files.dir, 'v-')), observed);
      await assert.rejects(stat(observed), { code: 'ENOENT' });
    }
  );
}

describe('result file', () => {
  it('reads a regular file, capped at what a result keeps', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-result-'));
    const file = join(dir.path, 'result.md');

    await writeFile(file, 'x'.repeat(RESULT_TEXT_MAX * 5));
    const text = await readResultFile(file);

    assert.equal(text.length, RESULT_TEXT_MAX * 4);
    const missing = await readResultFile(join(dir.path, 'missing.md'));

    assert.equal(missing, '');
  });

  it(
    'never follows a symlink the agent left in its place',
    {
      skip: process.platform === 'win32' && 'symlinks need privileges',
    },
    async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-result-'));
      const secret = join(dir.path, 'master.key');
      const file = join(dir.path, 'result.md');

      await writeFile(secret, 'secret');
      await symlink(secret, file);
      const text = await readResultFile(file);

      assert.equal(text, '');
    }
  );
});

for (const stage of ['setup', 'agent']) {
  it(`finishes ${stage} while a background process with redirected streams runs`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-wrapper-'));
    const home = dir.path;
    const jobId = 'background';
    const files = createPaths(home).job(jobId);
    const command = 'sleep 3 </dev/null >/dev/null 2>&1 & exit 0';
    const timeoutMs = 1000;
    await mkdir(files.dir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
      version: 1,
      jobId,
      attempt: 'first',
      provider: 'claude',
      parser: 'claude',
      model: null,
      command: '/bin/sh',
      args: ['-c', stage === 'agent' ? command : 'exit 0'],
      cwd: home,
      stdin: 'ignore',
      timeoutMs,
      setup: stage === 'setup' ? { command, env: [], timeoutMs } : null,
    });

    const code = await runExecWrapper({ home, jobId, env: {} });
    const status = await readJson(files.status, null);
    assert.equal(status.reason, 'exit');
    assert.equal(code, 0);
  });
}

it('fails the job with the reason, and stops its agent, when the agent cannot be recorded', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-record-'));
  const home = dir.path;
  const jobId = 'record';
  const files = createPaths(home).job(jobId);
  const worked = join(home, 'worked');
  await mkdir(files.dir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: '/bin/sh',
    args: ['-c', 'sleep 3; echo yes > "$1"', 'sh', worked],
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 20_000,
    // Puts a folder where the wrapper writes the agent's pid.
    setup: {
      command: `rm '${files.pidfile}' && mkdir -p '${files.pidfile}/taken'`,
      env: [],
      timeoutMs: 5_000,
    },
  });

  const code = await runExecWrapper({ home, jobId, env: {} });
  assert.equal(code, 1);
  const status = await readJson(files.status, null);
  assert.equal(status.reason, 'setup-error');
  assert.match(status.error, /^could not run the agent: E[A-Z]+: .*pid/);
  const finished = await pathExists(worked);
  assert.equal(finished, false, 'the agent was stopped');
});

/** @import {TrackedJob} from '../types.d.ts' */
/**
 * @param {string} text - A message of Codex
 * @returns {string}
 */
const codexMessage = text =>
  JSON.stringify({
    type: 'item.completed',
    item: { id: 'item', type: 'agent_message', text },
  });

it('takes the last message of a job of the agent user from its output, not from a file', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-shared-'));
  const home = dir.path;
  const jobId = 'shared';
  const files = createPaths(home).job(jobId);
  await mkdir(files.scratch, { recursive: true });
  await writeFile(
    join(home, 'stream'),
    `${codexMessage('Looking.')}\n${codexMessage('BLOCKER: no')}\n`
  );
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'codex',
    parser: 'codex',
    model: null,
    command: '/bin/sh',
    args: [
      '-c',
      'cat "$1"; printf APPROVED > "$2"',
      'sh',
      join(home, 'stream'),
      files.result,
    ],
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 10_000,
    shared: true,
  });

  const umask = process.umask();
  try {
    await runExecWrapper({ home, jobId, env: { PATH: process.env.PATH } });
  } finally {
    process.umask(umask);
  }
  const status = await readJson(files.status, null);
  assert.equal(status.resultText, 'BLOCKER: no');
});
it('opens the logins the agent and a first fix refreshed to the daemon while it runs', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-login-'));
  const home = dir.path;
  const jobId = 'login';
  const files = createPaths(home).job(jobId);
  const account = join(files.dir, ACCOUNT_DIR);
  const fixAccount = join(files.dir, FIX_ACCOUNT_DIR);
  await mkdir(account, { recursive: true });
  await mkdir(fixAccount);
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    gate: {
      commands: [],
      root: account,
      resumeArgs: [],
      env: [],
      firstFix: {
        target: 'codex:other',
        invocation: {
          provider: 'codex',
          parser: 'codex',
          model: 'other',
          command: 'unused',
          args: [],
          accountId: null,
        },
      },
    },
    command: '/bin/sh',
    args: [
      '-c',
      'umask 077; mkdir plugins; echo {} > new; mv new .credentials.json; echo {} > ../fix-account/auth.json; until [ -n "$(find .credentials.json -perm 660)" ] && [ -n "$(find ../fix-account/auth.json -perm 660)" ]; do sleep 0.1; done; exit 1',
    ],
    cwd: account,
    stdin: 'ignore',
    timeoutMs: 20_000,
    shared: true,
    setup: null,
  });
  const umask = process.umask();
  try {
    await runExecWrapper({ home, jobId, env: {} });
  } finally {
    process.umask(umask);
  }
  const status = await readJson(files.status, null);
  assert.equal(status.reason, 'exit');
  const login = await stat(join(account, '.credentials.json'));
  const plugins = await stat(join(account, 'plugins'));
  assert.equal(login.mode & 0o777, 0o660);
  assert.equal(plugins.mode & 0o770, 0o770);
});

it('runs merge checks without an agent and records failed command output', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
  });
  const checks = [
    [process.execPath, '-e', 'console.log("broken");process.exit(1)'],
    ['no-such-linter', '--check'],
    ['sh', '-c', 'no-such-formatter --check'],
    [process.execPath, '-e', 'require("no-such-package")'],
    ['sh', '-c', '(no-such-tool) || exit 1'],
    [process.execPath, '--version'],
  ];
  const job = await h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Checks',
      prompt: 'Run checks',
      mode: 'ro',
      provider: 'claude',
      metadata: { checks },
    },
    { by: 'merge-queue' }
  );
  await executor.start();
  const done = await waitForState(h.services, job.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.deepEqual(
    done.metadata.mergeReport.map((/** @type {string} */ report) =>
      report.replace(/-[a-f0-9]{64}$/, '')
    ),
    ['1', '127', '127', '127', '127', 'ok']
  );
  assert.deepEqual(done.metadata.checkProblems, [
    '',
    'no-such-linter is not installed in the check job. Add an install step before it',
    'no-such-formatter is not installed in the check job. Add an install step before it',
    `The packages of the project are not installed in the check job. Add an install step before ${process.execPath} -e require("no-such-package")`.slice(
      0,
      done.metadata.checkProblems[3].length
    ),
    'no-such-tool is not installed in the check job. Add an install step before it',
    '',
  ]);
});

it('tries accepted checks with their setup command and reports a missing program', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
  });
  const input = {
    project: 'demo',
    title: 'Checks',
    prompt: 'Run checks',
    mode: /** @type {const} */ ('ro'),
    provider: /** @type {const} */ ('claude'),
    maxAttempts: 1,
    metadata: {
      setup: 'echo ready > prepared',
      checks: [
        ['grep', '-q', 'ready', 'prepared'],
        ['no-such-program', '--version'],
        [process.execPath, '--version'],
      ],
    },
  };
  const accepted = await h.services.queue.enqueue(input, { by: 'merge-queue' });
  await executor.start();
  const done = await waitForState(h.services, accepted.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  const [prepared, missing, last] = done.metadata.mergeReport;
  assert.deepEqual([prepared, last], ['ok', 'ok']);
  assert.match(missing, /^127-[a-f0-9]{64}$/);
  // What they leave in their checkout is nobody's work.
  const alerts = await h.services.eventsLog.recent({ alerts: 'open' });
  assert.deepEqual(alerts, []);
  // Nobody else can name a setup command for a job.
  const own = await h.services.queue.enqueue(input, { by: 'token:agent' });
  await waitForState(h.services, own.id, ['succeeded', 'failed', 'parked']);
  await assert.rejects(readFile(h.paths.job(own.id).setup), { code: 'ENOENT' });
});

it('prefers the setup command of the project over an accepted one', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-setup-'));
  const runtime = /** @type {any} */ ({
    paths: createPaths(dir.path),
    baseEnv: {},
  });
  const run = /** @type {any} */ ({
    job: {
      id: 'checks',
      createdBy: 'merge-queue',
      metadata: { setup: 'npm ci' },
    },
    workspace: { created: true },
  });
  const own = await setupSpec(runtime, {
    ...run,
    project: { setupCommand: 'make deps' },
  });
  assert.equal(own?.command, 'make deps');
  const accepted = await setupSpec(runtime, { ...run, project: {} });
  assert.equal(accepted?.command, 'npm ci');
});

it('names a check that takes too long', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-slow-'));
  const jobId = 'slow';
  const files = createPaths(dir.path).job(jobId);
  const checks = [['true'], ['sleep', '30']];
  await mkdir(files.dir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: '/bin/false',
    args: [],
    cwd: dir.path,
    stdin: 'ignore',
    timeoutMs: 1000,
    setup: null,
    checks,
    checksEnv: ['PATH'],
  });
  await runExecWrapper({ home: dir.path, jobId });
  const status = await readJson(files.status, null);
  const item = /** @type {any} */ ({
    stopping: null,
    state: { timeoutMin: 1, job: { metadata: { checks } } },
  });
  assert.equal(
    describeFailure(item, status, ''),
    'timed out after 1 min (swarm.jobTimeoutMin) in `sleep 30`'
  );
});

it('regenerates the lockfile before setup and names the command that failed', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    // Like npm ci, this needs the lockfile first.
    setupCommand: 'grep -q new package-lock.json',
  });
  const base = git(source, ['rev-parse', 'HEAD']);
  const lockfile = {
    paths: ['package-lock.json'],
    command: ['/bin/sh', '-c', 'echo "new" > package-lock.json'],
  };
  const job = await h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Regenerate',
      prompt: 'Regenerate conflicted outputs',
      mode: 'rw',
      maxAttempts: 1,
      provider: 'claude',
      metadata: {
        deterministic: true,
        replayChange: true,
        generateFrom: base,
        prior: { files: lockfile.paths },
        regenerate: [lockfile],
        checks: [lockfile.command, [process.execPath, '-e', 'process.exit(3)']],
      },
    },
    { by: 'merge-queue' }
  );
  await executor.start();
  const done = await waitForState(h.services, job.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'failed');
  assert.match(
    done.error ?? '',
    /Regeneration failed: .*process\.exit\(3\) \(exit code 3\)/
  );
});

/** @param {string} name - Failed test
 * @param {number} time - Variable duration
 * @returns {string}
 */
const result = (name, time) => {
  const report = checkOutput();
  report.output(
    Buffer.from(
      `ℹ fail 1\nℹ duration_ms ${time}\n✖ failing tests:\n\ntest at test.mjs:5:1\n✖ ${name} (${time}ms)\n`
    )
  );
  return report.result(1);
};
it('matches Node failures across timing changes and keeps new test names distinct', () => {
  assert.equal(result('one', 1), result('one', 2));
  assert.notEqual(result('one', 1), result('two', 1));
});

it('matches Node failures when a UTF-8 character crosses chunks', () => {
  const output = Buffer.from(
    'ℹ fail 1\n✖ failing tests:\n\ntest at test.mjs:5:1\n✖ café (2ms)\n'
  );
  const split = output.indexOf(0xc3) + 1;
  const report = checkOutput();
  report.output(output.subarray(0, split));
  report.output(output.subarray(split));
  assert.equal(report.result(1), result('café', 1));
});

it('says that the disk was full instead of reporting a failed check', async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-full-'));
  const home = dir.path;
  const jobId = 'full';
  const files = createPaths(home).job(jobId);
  await mkdir(files.scratch, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: '/bin/false',
    args: [],
    checks: [
      ['true'],
      ['/bin/sh', '-c', 'echo "write: No space left on device"; exit 1'],
    ],
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 20_000,
    setup: null,
  });
  t.mock.method(promises, 'statfs', async () => ({ bavail: 1, bsize: 4096 }));
  syncBuiltinESMExports();
  restoreBuiltinsAfter(t);

  await runExecWrapper({ home, jobId, env: { PATH: process.env.PATH } });
  const status = await readJson(files.status, null);
  assert.deepEqual(status.mergeReport, ['ok'], 'the failed check is left out');
  const item = /** @type {TrackedJob} */ ({
    stopping: null,
  });
  const message = describeFailure(item, status, '');
  assert.match(message, /ENOSPC: no space left on device/);
  assert.equal(exitKind(item, status, { resource: null, message }), 'disk');
});

for (const checks of [undefined, [['true']]]) {
  it(`turns ${checks ? 'successful checks' : 'an otherwise successful launch'} into a failure on a blocking hook`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-pre-push-'));
    const home = dir.path;
    const jobId = 'hooks';
    const files = createPaths(home).job(jobId);
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
      version: 1,
      jobId,
      attempt: 'first',
      provider: 'claude',
      parser: 'claude',
      model: null,
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: home,
      stdin: 'ignore',
      timeoutMs: 10000,
      shared: true,
      checks,
      checksEnv: ['PATH'],
      prePush: [{ command: [process.execPath, '-e', 'process.exit(1)'] }],
    });
    const mask = process.umask();
    try {
      const env = { PATH: process.env.PATH };
      const code = await runExecWrapper({ home, jobId, env });
      const status = await readJson(files.status, null);
      assert.equal(code, 1);
      assert.equal(status.exitCode, 1);
    } finally {
      process.umask(mask);
    }
  });
}

for (const scenario of [
  'included prefix',
  'conflicting additions',
  'reverted prefix',
  'automatic replay',
  'missing base',
  'unrelated base',
]) {
  it(`checks the full reviewed squash (${scenario})`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const start = git(source, ['rev-parse', 'HEAD']);
    await writeFile(join(source, 'first'), 'first');
    git(source, ['add', 'first']);
    git(source, ['commit', '-qm', 'prefix']);
    git(source, ['switch', '-q', '-c', 'topic']);
    await writeFile(join(source, 'reviewed'), 'reviewed');
    git(source, ['add', 'reviewed']);
    git(source, ['commit', '-qm', 'topic']);
    const mergeHead = git(source, ['rev-parse', 'HEAD']);
    git(source, ['switch', '-q', 'main']);
    if (scenario === 'conflicting additions') {
      await writeFile(join(source, 'reviewed'), 'target');
      git(source, ['add', 'reviewed']);
    }
    if (scenario === 'reverted prefix') {
      git(source, ['revert', '--no-edit', 'HEAD']);
    }
    git(source, ['commit', '--allow-empty', '-qm', 'moved']);
    const base = git(source, ['rev-parse', 'HEAD']);
    const boundary = scenario === 'unrelated base' ? base : start;
    const reviewedBase = scenario === 'missing base' ? undefined : boundary;
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Rebuild',
        prompt: 'Rebuild',
        mode: 'rw',
        baseRef: 'main',
        provider: 'claude',
        metadata: {
          deterministic: true,
          replayChange: scenario === 'automatic replay',
          mergeHead,
          reviewedBase,
          mergeMethod: 'squash',
          mergeMessage: 'topic',
        },
      },
      { by: 'merge-queue' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    const refused = {
      'conflicting additions': /^Reviewed changes conflict with target in /,
      'reverted prefix': /differs from the reviewed change in first\./,
      'missing base': /^(?!Reviewed changes conflict with target)./,
      'unrelated base': /^(?!Reviewed changes conflict with target)./,
    }[scenario];
    if (refused) {
      assert.equal(done.state, 'failed');
      assert.match(done.error ?? '', refused);
      assert.equal(done.metadata.commit, undefined);
      return;
    }
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.resultSummary, 'INTEGRATED', done.metadata.gitError);
    assert.equal(done.metadata.baseCommit, base);
    if (scenario === 'automatic replay') {
      assert.ok(done.metadata.replay);
      assert.equal(done.metadata.pushed, true);
    }
    assert.equal(done.metadata.commits, 1);
    assert.equal(
      git(source, ['show', `${done.metadata.commit}:first`]),
      'first'
    );
    assert.equal(
      git(source, ['show', `${done.metadata.commit}:reviewed`]),
      'reviewed'
    );
  });
}

for (const [role, kind, named] of /** @type {const} */ ([
  ['writer', 'agent', true],
  ['writer', 'agent', false],
  ['reviewer', 'review', true],
  ['reviewer', 'review', false],
  ['helped writer', 'agent', true],
])) {
  it(`records the hunk ${role} model only when usage names it (${named})`, async t => {
    const h = await createExecutorHarness();
    if (!named) {
      await writeFile(h.linesFile, UNNAMED_STREAM);
    }
    if (role === 'helped writer') {
      await writeFile(h.linesFile, HELPED_STREAM);
    }
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const settings = await h.services.settings.getAll();
    const project = await h.services.projects.create({
      name: 'scratch-worker',
      sourceKind: 'git',
      source: 'file:///missing-project.git',
      pushBranches: true,
      setupCommand: 'exit 1',
      providerOverrides: { mergeQueue: { enabled: true } },
    });
    const repairPolicy = fingerprint(
      { ...settings.mergeQueue, enabled: true },
      settings
    );
    const job = await h.services.queue.enqueue(
      {
        project: project.id,
        title: 'Repair',
        prompt: 'Return replacements',
        provider: 'claude',
        model: 'claude-sonnet-5',
        kind,
        mode: 'ro',
        metadata: { hunkOnly: true, repairPolicy, target: 'claude' },
      },
      { by: 'merge-queue' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.model, 'claude-sonnet-5');
    const confirmed = named ? 'claude-sonnet-5' : undefined;
    assert.equal(done.metadata.repairModel, confirmed);
    assert.equal(reportedModel(done), confirmed);
    assert.equal(done.metadata.baseCommit, null);
    assert.ok(done.resultSummary);
  });
}
