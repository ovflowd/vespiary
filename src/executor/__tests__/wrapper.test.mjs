import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readJson, writeJsonAtomic } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { fingerprint } from '#git/repair-policy.mjs';
import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { checkOutput } from '../check-output.mjs';
import { ACCOUNT_DIR, LAUNCH_FILE } from '../constants.mjs';
import { clearScratch } from '../job-files.mjs';
import { readResultFile, runExecWrapper } from '../wrapper.mjs';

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
    await mkdir(files.dir, { recursive: true });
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
it('opens a login the agent refreshed to the daemon while it runs', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-login-'));
  const home = dir.path;
  const jobId = 'login';
  const files = createPaths(home).job(jobId);
  const account = join(files.dir, ACCOUNT_DIR);
  await mkdir(account, { recursive: true });
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId,
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: '/bin/sh',
    args: [
      '-c',
      'umask 077; mkdir plugins; echo {} > new; mv new .credentials.json; until [ -n "$(find .credentials.json -perm 660)" ]; do sleep 0.1; done; exit 1',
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
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
  });
  const checks = [
    [process.execPath, '-e', 'console.log("broken");process.exit(1)'],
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
  assert.match(done.metadata.mergeReport[0], /^1-[a-f0-9]{64}$/);
  assert.equal(done.metadata.mergeReport[1], 'ok');
});

it('regenerates the lockfile before setup and names the command that failed', async t => {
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
 * @param {number} time - Variable duration */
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

it('turns an otherwise successful launch into a failure on a blocking hook', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-pre-push-'));
  const home = dir.path;
  const jobId = 'hooks';
  const files = createPaths(home).job(jobId);
  await mkdir(files.scratch, { recursive: true });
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
    prePush: [{ command: [process.execPath, '-e', 'process.exit(1)'] }],
  });
  const mask = process.umask();
  try {
    const code = await runExecWrapper({ home, jobId, env: {} });
    const status = await readJson(files.status, null);
    assert.equal(code, 1);
    assert.equal(status.exitCode, 1);
  } finally {
    process.umask(mask);
  }
});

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
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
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
      'conflicting additions': /^Reviewed changes conflict with target$/,
      'reverted prefix': /restore a change the target removed.* in first\./,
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

it('runs a hunk worker with neither checkout nor project setup', async t => {
  const h = await createExecutorHarness();
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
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
  assert.equal(done.metadata.baseCommit, null);
  assert.ok(done.resultSummary);
});
