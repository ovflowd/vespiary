import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { readJson } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import {
  claudeStream,
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { gateSpec } from '../completion-gate.mjs';
import { LAUNCH_FILE } from '../constants.mjs';
import { runExecWrapper } from '../wrapper.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';

for (const outcome of [
  'pass',
  'repair',
  'exhaust',
  'provider error',
  'timeout',
  'spawn error',
  'cancel',
]) {
  it(`runs isolated Git gate with ${outcome}`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-gate-'));
    const home = dir.path;
    const jobId = 'gate';
    const root = join(home, 'work');
    const cwd = join(root, 'src');
    await mkdir(cwd, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    const files = createPaths(home).job(jobId);
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      VESPIARY_TOKEN: 'private',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '*',
    };
    const command = join(home, 'provider');
    const script = outcome === 'timeout' ? 'exec sleep 5' : 'exit 9';
    const first = outcome === 'spawn error' ? 'rm "$0"' : 'true';
    const stop =
      outcome === 'cancel' ? `touch '${files.dir}/stop'; exec sleep 5;` : '';
    const check = `set -e
    test -z "$VESPIARY_TOKEN"
    test "$GIT_CONFIG_COUNT" = 6
    test "$GIT_CONFIG_VALUE_2" = /dev/null
    GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git status --porcelain
    echo checked >> attempts
    test -f ready || { ${stop} echo insufficient_quota; exit 1; }`;
    const repair = outcome === 'repair' ? 'touch ready' : script;
    const resume = outcome === 'exhaust' ? 'true' : repair;
    const provider = `#!/bin/sh
set -e
if test "$#" -gt 0; then
 test "$1" = sess-1
 grep -q insufficient_quota
 ${resume}
else
 ${first}
 ${outcome === 'pass' ? 'touch ready' : 'true'}
fi
cat <<'END'
${claudeStream('done')}
END
`;
    await writeFile(command, provider, { mode: 0o700 });
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
      version: 1,
      jobId,
      attempt: 'first',
      provider: 'claude',
      parser: 'claude',
      model: null,
      command,
      args: [],
      cwd,
      stdin: 'ignore',
      timeoutMs: outcome === 'timeout' ? 500 : 5000,
      gate: gateSpec(
        [['/bin/sh', '-c', check]],
        ['VESPIARY_RESUME_SESSION'],
        env,
        root
      ),
    });
    await runExecWrapper({ home, jobId, env });
    const status = await readJson(files.status, null);
    const attempts = await readFile(join(cwd, 'attempts'), 'utf8');
    assert.equal(attempts, 'checked\n'.repeat(count(outcome)));
    assert.equal(status.gatePassed, ['pass', 'repair'].includes(outcome));
    assert.equal(status.reason, reasons.get(outcome) ?? 'exit');
    if (outcome === 'provider error') {
      assert.equal(status.exitCode, 9);
    }
    if (outcome === 'cancel') {
      // The queue retries a stopped job, but not one that failed its checks.
      assert.equal(status.error, null);
    }
  });
}
const reasons = new Map([
  ['exhaust', 'setup-error'],
  ['timeout', 'timeout'],
  ['spawn error', 'spawn-error'],
  ['cancel', 'cancelled'],
]);
/**
 * @param {string} outcome - Gate scenario
 * @returns {1 | 3 | 2}
 */
function count(outcome) {
  if (outcome === 'exhaust') {
    return 3;
  }
  return outcome === 'repair' ? 2 : 1;
}

it('settles quota text from a failing check without provider failover', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    providerOverrides: {
      mergeQueue: {
        checks: [['/bin/sh', '-c', 'echo "Error: insufficient_quota"; exit 1']],
      },
    },
  });
  const job = await h.services.queue.enqueue(
    { project: 'demo', provider: 'claude', title: 'Repair', prompt: 'edit' },
    { by: 'test' }
  );
  await executor.start();
  const done = await waitForState(h.services, job.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'failed', done.error ?? '');
  assert.equal(done.attempts, 1);
  assert.match(
    done.error ?? '',
    /blocked: gate failing[\s\S]+Error: insufficient_quota/
  );
  assert.match(
    String(done.metadata.gateFailureSummary),
    /^Check failed.*\(exit 1\).*Error: insufficient_quota$/
  );
  assert.equal(
    h.eventsOf('job.failed').at(-1)?.data.gateFailureSummary,
    done.metadata.gateFailureSummary
  );
});

for (const [list, enabled, baseRef, literal] of /** @type {const} */ ([
  ['jobChecks', true],
  ['checks', false],
  ['checks', true, 'origin/main', true],
  ['checks', true, 'origin/main', false],
  ['jobChecks', true, 'refs/remotes/origin/main', true],
])) {
  it(`runs ${list} and says so when the merge queue is ${enabled ? 'on' : 'off'} (${baseRef ?? 'default'}, literal branch ${Boolean(literal)})`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    if (literal) {
      git(source, ['branch', 'origin/main']);
    }
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const ran = join(h.paths.home, 'ran');
    /**
     * @param {string} name - Setting that the command stands for
     * @returns {string[]}
     */
    const command = name => ['/bin/sh', '-c', `echo ${name} >> "$0"`, ran];
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        mergeQueue: {
          enabled,
          checks: [command('checks')],
          jobChecks: [command('jobChecks')],
        },
      },
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        provider: 'claude',
        title: 'Work',
        prompt: 'edit',
        baseRef,
      },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const commands = await readFile(ran, 'utf8');
    assert.equal(commands, `${list}\n`);
    assert.equal(done.metadata.gatePassed, true);
    assert.equal(done.metadata.gateChecks, list);
    const { id } = await h.services.queue.enqueue(
      {
        project: 'demo',
        provider: 'claude',
        title: 'Read',
        prompt: 'x',
        mode: 'ro',
      },
      { by: 'test' }
    );
    const unchecked = await waitForState(h.services, id, ['succeeded']);
    assert.equal(unchecked.metadata.gateChecks, undefined);
  });
}

for (const stage of ['setup', 'checks']) {
  it(`scopes Git trust to the worktree during ${stage}`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-git-'));
    const home = dir.path;
    const jobId = 'check';
    const files = createPaths(home).job(jobId);
    const root = join(home, 'work');
    const cwd = join(root, 'src');
    await mkdir(cwd, { recursive: true });
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q'], { cwd: root });
    const command =
      'test -z "$VESPIARY_TOKEN" && test "$GIT_CONFIG_VALUE_2" = /dev/null && GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git status --porcelain && touch checked';
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
      version: 1,
      jobId,
      attempt: 'first',
      provider: 'claude',
      parser: 'claude',
      model: null,
      command: '/bin/true',
      args: [],
      cwd,
      stdin: 'ignore',
      timeoutMs: 5000,
      workspaceRoot: root,
      setup:
        stage === 'setup' ? { command, env: ['PATH'], timeoutMs: 5000 } : null,
      checks: stage === 'checks' ? [['/bin/sh', '-c', command]] : undefined,
      checksEnv: ['PATH'],
    });
    const code = await runExecWrapper({
      home,
      jobId,
      env: { PATH: process.env.PATH, VESPIARY_TOKEN: 'private' },
    });
    assert.equal(code, 0);
    const marker = await readFile(join(cwd, 'checked'), 'utf8');
    assert.equal(marker, '');
  });
}

for (const stage of ['completion', 'merge']) {
  for (const scenario of [
    'restricted parent',
    'writable ancestor',
    'read-only cache',
    ...(process.platform === 'linux' ? ['cleanup error'] : []),
  ]) {
    it(`records ${stage} checks with a ${scenario}`, async t => {
      await using work = await mkdtempDisposable(
        join(tmpdir(), 'vsp-wrapper-')
      );
      const home = await fs.realpath(work.path);
      const jobId = 'check';
      const files = createPaths(home).job(jobId);
      await mkdir(files.scratch, { recursive: true, mode: 0o700 });
      const env = { PATH: process.env.PATH, TMPDIR: join(home, 'missing') };
      const cache =
        scenario === 'read-only cache' ? 'chmod 555 "$TMPDIR/mod"' : 'true';
      const check = `set -e
        test "$TMPDIR" = "$TEMP" && test "$TMP" = "$TMUX_TMPDIR"
        test "$TMPDIR" = "$TMP"
        echo "$TMPDIR" > observed
        mkdir "$TMPDIR/mod"
        echo x > "$TMPDIR/mod/go.mod"
        ${cache}`;
      const checks = [['/bin/sh', '-c', check]];
      await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
        version: 1,
        jobId,
        attempt: 'first',
        provider: 'claude',
        parser: 'claude',
        model: null,
        command: '/bin/true',
        args: [],
        cwd: home,
        stdin: 'ignore',
        timeoutMs: 5000,
        ...(stage === 'completion'
          ? { gate: gateSpec(checks, [], env, home) }
          : { checks, checksEnv: ['PATH'] }),
      });
      if (scenario === 'writable ancestor') {
        // A writable non-sticky ancestor on every candidate path.
        const unsafe = dirname(files.dir);
        await fs.chmod(unsafe, 0o777);
        const original = fs.lstat;
        t.mock.method(fs, 'lstat', (/** @type {string} */ path) =>
          original(
            ['/var', '/private', '/dev/shm', '/tmp'].includes(path)
              ? unsafe
              : path
          )
        );
      }
      const { access } = fs;
      let refused = false;
      /** @type {typeof access} */
      const restricted = async (path, mode) => {
        if (
          scenario !== 'writable ancestor' &&
          (path === '/tmp' || path === '/private/tmp')
        ) {
          throw new Error('read-only system temp');
        }
        if (
          !refused &&
          scenario === 'cleanup error' &&
          path === '/proc/self/fd'
        ) {
          refused = true;
          throw new Error('unavailable procfs');
        }
        await access(path, mode);
      };
      t.mock.method(fs, 'access', restricted);
      syncBuiltinESMExports();
      restoreBuiltinsAfter(t);
      const code = await runExecWrapper({ home, jobId, env });
      const status = await readJson(files.status, null);
      if (scenario === 'writable ancestor') {
        assert.equal(status.reason, 'setup-error');
        assert.match(status.error, /Untrusted parent/);
        return;
      }
      assert.equal(code, 0, status.error);
      assert.equal(status.exitCode, 0);
      if (stage === 'completion') {
        assert.equal(status.gatePassed, true);
      } else {
        assert.deepEqual(status.mergeReport, ['ok']);
      }
      const observed = await readFile(join(home, 'observed'), 'utf8');
      const tree = dirname(observed.trim());
      assert.ok(!tree.startsWith(home));
      assert.ok(Buffer.byteLength(observed.trim()) <= 32, observed);
      if (scenario === 'cleanup error') {
        assert.equal(refused, true);
        await fs.rm(tree, { recursive: true, force: true });
      } else {
        await assert.rejects(lstat(tree), { code: 'ENOENT' });
      }
    });
  }
}

for (const stage of ['setup only', 'completion', 'merge']) {
  it(`keeps setup installs and group access for shared jobs with ${stage}`, async () => {
    await using work = await mkdtempDisposable(join(tmpdir(), 'vsp-shared-'));
    const home = await fs.realpath(work.path);
    const jobId = 'shared';
    const files = createPaths(home).job(jobId);
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });
    const cwd = join(home, 'work');
    await mkdir(cwd);
    const env = {
      PATH: process.env.PATH,
      HOME: files.scratch,
      TMPDIR: files.scratch,
    };
    const check =
      'grep -q installed "$HOME/tool" && mkdir coverage && echo done > report';
    const checks = [['/bin/sh', '-c', check]];
    const gate = gateSpec(checks, [], env, cwd);
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
      version: 1,
      jobId,
      attempt: 'first',
      provider: 'claude',
      parser: 'claude',
      model: null,
      command: '/bin/sh',
      args: ['-c', 'grep -q installed "$HOME/tool" && touch agent'],
      cwd,
      shared: true,
      stdin: 'ignore',
      timeoutMs: 5000,
      setup: {
        command: 'echo installed > "$HOME/tool"',
        env: gate.env,
        timeoutMs: 5000,
      },
      gate: stage === 'completion' ? gate : undefined,
      checks: stage === 'merge' ? checks : undefined,
      checksEnv: gate.env,
    });
    const mask = process.umask();
    try {
      const code = await runExecWrapper({ home, jobId, env });
      assert.equal(code, 0);
    } finally {
      process.umask(mask);
    }
    if (stage !== 'merge') {
      await lstat(join(cwd, 'agent'));
    }
    if (stage !== 'setup only') {
      const report = await lstat(join(cwd, 'report'));
      const coverage = await lstat(join(cwd, 'coverage'));
      assert.equal(report.mode & 0o777, 0o660);
      assert.equal(coverage.mode & 0o777, 0o770);
    }
  });
}
