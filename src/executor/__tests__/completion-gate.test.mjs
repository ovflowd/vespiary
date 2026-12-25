import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { readJson, writeJsonAtomic } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import {
  claudeStream,
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';

import { gateSpec } from '../completion-gate.mjs';
import { LAUNCH_FILE } from '../constants.mjs';
import { runExecWrapper } from '../wrapper.mjs';

for (const outcome of [
  'pass',
  'repair',
  'exhaust',
  'provider error',
  'timeout',
  'spawn error',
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
    await mkdir(files.scratch, { recursive: true });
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
    const check = `set -e
    test -z "$VESPIARY_TOKEN"
    test "$GIT_CONFIG_COUNT" = 4
    test "$GIT_CONFIG_VALUE_2" = /dev/null
    GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git status --porcelain
    echo checked >> attempts
    test -f ready || { echo insufficient_quota; exit 1; }`;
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
  });
}
const reasons = new Map([
  ['exhaust', 'setup-error'],
  ['timeout', 'timeout'],
  ['spawn error', 'spawn-error'],
]);
/** @param {string} outcome - Gate scenario */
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
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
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
  assert.match(done.error ?? '', /blocked: gate failing/);
});

for (const [list, enabled] of /** @type {const} */ ([
  ['jobChecks', true],
  ['checks', false],
])) {
  it(`runs ${list} and says so when the merge queue is ${enabled ? 'on' : 'off'}`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const ran = join(h.paths.home, 'ran');
    /** @param {string} name - Setting that the command stands for */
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
      { project: 'demo', provider: 'claude', title: 'Work', prompt: 'edit' },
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
    await mkdir(files.scratch, { recursive: true });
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
