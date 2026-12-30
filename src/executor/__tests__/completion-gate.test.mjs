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
import { it, mock } from 'node:test';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { mergeQueueSchema } from '#config/sections/merge-queue.mjs';
import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { readJson } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';

import { XML_LIMIT } from '../check-evidence.mjs';
import { checkNote } from '../check-report.mjs';
import { gateSpec, requirements } from '../completion-gate.mjs';
import { LAUNCH_FILE } from '../constants.mjs';
import { prepareFix } from '../prepare-fix.mjs';
import * as supervisors from '../supervisor.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { LaunchSpec, Supervisor } from '../wrapper-types.d.ts' */

// Runs push hooks without Bubblewrap, which needs user namespaces that some
// CI hosts deny. The sandbox itself has its own tests. The fixtures load the
// wrapper too, so they come after the mock.
mock.module('../supervisor.mjs', {
  namedExports: {
    /**
     * @param {Parameters<typeof supervisors.createSupervisor>[0]} options
     * @returns {Supervisor} The supervisor of the run.
     */
    createSupervisor(options) {
      const supervisor = supervisors.createSupervisor(options);
      const { run } = supervisor;
      supervisor.run = (command, args, ...rest) => {
        const inner = args.slice(args.indexOf('--') + 1);
        return command === '/usr/bin/bwrap'
          ? run(inner[0], inner.slice(1), ...rest)
          : run(command, args, ...rest);
      };
      return supervisor;
    },
  },
});
const {
  claudeStream,
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} = await import('#test/executor.mjs');
const { runExecWrapper } = await import('../wrapper.mjs');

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
    test "$GIT_CONFIG_COUNT" = 8
    test "$GIT_CONFIG_VALUE_2" = /dev/null
    GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git status --porcelain
    echo checked >> attempts
    test -f ready || { ${stop} seq 2000; echo insufficient"_"quota; exit 1; }`;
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
    assert.ok(status.checkRuns[0].durationMs >= 0);
    assert.equal(
      status.checkRuns[0].code,
      outcome === 'cancel' ? null : Number(outcome !== 'pass')
    );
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

// The quotes keep what the hook says out of the command.
const refuse = 'seq 2000; echo hook says "no"; exit 1';
const stop = 'touch ../jobs/push/stop; exec sleep 5';
/** A check, a push hook, and who ran until the job ended.
 * @type {{name:string,quiet?:boolean,check?:string,hook:string,failure?:string,seconds?:number,ran:string,passes?:boolean,stopped?:boolean,says?:RegExp}[]} */
const pushes = [
  {
    name: 'repaired',
    hook: `test -f ready || { ${refuse}; }`,
    ran: 'agent check hook agent check hook',
    passes: true,
  },
  {
    name: 'never repaired',
    hook: refuse,
    ran: 'agent check hook agent check hook agent check hook',
  },
  {
    name: 'after two failed checks',
    check: 'test "$(grep -c agent order)" -gt 2',
    hook: refuse,
    ran: 'agent check agent check agent check hook',
  },
  {
    name: 'only a warning',
    hook: refuse,
    failure: 'warn',
    ran: 'agent check hook',
    passes: true,
  },
  {
    name: 'emptying the log',
    hook: 'test -f ready || { echo hook says "no" > /dev/stderr; exit 1; }',
    ran: 'agent check hook agent check hook',
    passes: true,
  },
  {
    // Each turn leaves the log as long as the one before.
    name: 'emptying a log that the agent left empty',
    quiet: true,
    hook: 'echo hook says "no" > /dev/stderr; exit 1',
    ran: 'agent check hook agent check hook agent check hook',
  },
  {
    name: 'a long command',
    hook: `: ${'x'.repeat(1400)}; ${refuse}`,
    ran: 'agent check hook agent check hook agent check hook',
  },
  {
    name: 'printing a private key',
    hook: 'cat key; echo hook says "no"; exit 1',
    ran: 'agent check hook agent check hook agent check hook',
  },
  {
    name: 'after a check that prints the start of a private key',
    check: 'head -n 400 key; exit 1',
    hook: 'true',
    ran: 'agent check agent check agent check',
    says: /\[redacted\]/,
  },
  {
    // Only the part before the value says that it is a secret.
    name: 'after a check that prints a long secret',
    check: `printf 'DEPLOY_KEY="'; sed '1d;$d' key | tr '\\n' ' '; echo '"'; echo check says "no"; exit 1`,
    hook: 'true',
    ran: 'agent check agent check agent check',
    says: /check says no/,
  },
  {
    name: 'out of time',
    hook: 'test -f ready || exec sleep 5',
    seconds: 1,
    ran: 'agent check hook agent check hook',
    passes: true,
    // What the agent itself printed is not part of the hook's output.
    says: /timed out after 1 s\): .*\nEnd of the output:\n\[vespiary\] pre-push failed/,
  },
  {
    name: 'naming the failed tests and hiding secrets',
    hook: 'cat printed; exit 1',
    ran: 'agent check hook agent check hook agent check hook',
    says: /Failed tests:\n✖ adds numbers \(1ms\)\n✖ signs in with password=\[redacted\] \(1ms\)\nEnd of the output:\n[\s\S]*\npushing with \[redacted\]\n/,
  },
  {
    // The masking takes the word "basic" for a login header. All is masked
    // before it is cut, so it hides everything after the word.
    name: 'printing a word that looks like a header',
    hook: 'echo a ba"sic" test; seq 2000; echo hook says "no"; exit 1',
    ran: 'agent check hook agent check hook agent check hook',
    says: /End of the output:\na basic \[redacted\]$/,
  },
  {
    // The part that is read starts inside the first key, without the line
    // that says what it is.
    name: 'printing more than is read, from inside a private key',
    hook: 'cat cut; exit 1',
    ran: 'agent check hook agent check hook agent check hook',
    says: /pre-push failed \(block, exit code 1\): \[.*\]$/,
  },
  {
    name: 'stopped during the check',
    check: stop,
    hook: 'true',
    ran: 'agent check',
    stopped: true,
  },
  {
    name: 'stopped during the hook',
    hook: stop,
    ran: 'agent check hook',
    stopped: true,
  },
];
for (const { name, quiet, check = 'true', hook, ran, ...end } of pushes) {
  it(`sends a failing push hook back to the agent: ${name}`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-push-'));
    const home = dir.path;
    const jobId = 'push';
    const cwd = join(home, 'work');
    await mkdir(cwd);
    const begin = '-----BEGIN PRIVATE KEY-----\n';
    const key = `${begin}${'leaked\n'.repeat(500)}-----END PRIVATE KEY-----\n`;
    // Longer than the part of the output that the agent gets.
    await writeFile(join(cwd, 'key'), key);
    // All but 900 of the 48 KiB that are read are a key without an end.
    await writeFile(
      join(cwd, 'cut'),
      `${key}${begin}${'leaked\n'.repeat(8000)}`.slice(
        0,
        key.length + 48 * 1024 - 900
      )
    );
    await writeFile(
      join(cwd, 'printed'),
      `✖ adds numbers (1ms)\n✖ signs in with password=leaked-phrase (1ms)\n${'detail\n'.repeat(3000)}pushing with ghp_leaked0123456789abcdef\n`
    );
    const files = createPaths(home).job(jobId);
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });
    const env = { PATH: process.env.PATH, HOME: home };
    const command = join(home, 'provider');
    await writeFile(
      command,
      `#!/bin/sh
set -e
echo agent >> order
${quiet ? '' : 'seq 2000 >&2'}
if test "$#" -gt 0; then
  test "$1" = sess-1
  cat >> feedback
  touch ready
fi
cat <<'END'
${claudeStream('done')}
END
`,
      { mode: 0o700 }
    );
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
      timeoutMs: 5000,
      shared: true,
      gate: gateSpec(
        [['/bin/sh', '-c', `echo check >> order; ${check}`]],
        ['VESPIARY_RESUME_SESSION'],
        env,
        cwd
      ),
      prePush: [
        {
          command: ['/bin/sh', '-c', `echo hook >> order; ${hook}`],
          timeoutSeconds: end.seconds,
          failure: end.failure,
        },
      ],
    });
    const mask = process.umask();
    try {
      await runExecWrapper({ home, jobId, env });
    } finally {
      process.umask(mask);
    }
    const status = await readJson(files.status, null);
    const order = await readFile(join(cwd, 'order'), 'utf8');
    assert.equal(order.trim().replaceAll('\n', ' '), ran);
    assert.equal(status.exitCode, end.passes ? 0 : 1);
    assert.equal(status.gatePassed, Boolean(end.passes));
    if (end.stopped) {
      // The queue retries a stopped job, but not one that failed its checks.
      assert.equal(status.reason, 'cancelled');
      assert.equal(status.error, null);
      return;
    }
    if (!end.passes) {
      assert.match(status.error, /^blocked: gate failing\n/);
    }
    if (end.failure !== 'warn') {
      const feedback = await readFile(join(cwd, 'feedback'), 'utf8');
      const last = end.passes ? feedback : status.error;
      if (ran.endsWith('hook')) {
        assert.match(last, /pre-push failed \(block, .*\["\/bin\/sh","-c",/);
        if (!end.passes) {
          assert.match(
            status.gateFailureSummary,
            /^Check failed · pre-push failed \(block, /
          );
          assert.doesNotMatch(status.gateFailureSummary, /leaked/);
        }
      }
      assert.match(last, end.says ?? /hook says no/);
      assert.doesNotMatch(`${feedback}${status.error}`, /leaked/);
    }
  });
}

it('requires the push hooks only for work that Vespiary pushes', () => {
  const project = {
    source: 'https://example.org/demo.git',
    providerOverrides: { mergeQueue: { checks: [['npm', 'test']] } },
  };
  const settings = /** @type {Settings} */ (
    /** @type {unknown} */ ({
      mergeQueue: mergeQueueSchema.parse(undefined),
      gitPolicy: gitPolicySchema.parse({
        repoPrePush: true,
        prePush: [{ command: ['lint'], failure: 'warn' }],
      }),
    })
  );
  /**
   * @param {boolean} push - Whether Vespiary pushes the branch
   * @returns {{ commands: string[][]; prePush: NonNullable<LaunchSpec['prePush']>; blocking: string[][]; }} The check commands and hooks of the launch.
   */
  const required = push => {
    const job = { mode: 'rw', kind: 'agent', metadata: {}, project };
    const item = /** @type {any} */ ({ state: { job, push } });
    const workspace = /** @type {any} */ ({ isGit: true });
    return requirements(item, workspace, settings);
  };
  const pushed = required(true);
  const hook = `git hook run --ignore-missing pre-push -- origin ${project.source}`;
  assert.deepEqual(
    pushed.prePush.map(row => [row.command.join(' '), row.failure]),
    [
      ['lint', 'warn'],
      [hook, 'block'],
    ]
  );
  assert.deepEqual(
    pushed.blocking.map(command => command.join(' ')),
    ['npm test', hook]
  );
  assert.deepEqual(required(false), {
    commands: [['npm', 'test']],
    prePush: [],
    blocking: [['npm', 'test']],
  });
});

for (const outcome of ['repaired', 'exhausted']) {
  it(`checks a merge queue repair before its commit: ${outcome}`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const base = git(source, ['rev-parse', 'HEAD']);
    git(source, ['switch', '-q', '-c', 'topic']);
    await writeFile(join(source, 'bad'), 'bad');
    git(source, ['add', 'bad']);
    git(source, ['commit', '-qm', 'approved change']);
    const candidate = git(source, ['rev-parse', 'HEAD']);
    git(source, ['switch', '-q', 'main']);
    const command = join(h.paths.home, 'provider');
    const log = join(h.paths.home, 'log');
    await writeFile(
      command,
      `#!/bin/sh
case "$1" in
  --version) echo '9.9.9 (fake)'; exit ;;
  auth) echo '{"loggedIn": true}'; exit ;;
esac
cat >> '${log}'
echo turn >> attempt
if grep -q 'needs the fix' '${log}'; then
  ${outcome === 'repaired' ? 'touch fix' : 'true'}
fi
cat '${h.linesFile}'
`,
      { mode: 0o700 }
    );
    await h.services.settings.update('providers', { claude: { command } });
    const check = [
      '/bin/sh',
      '-c',
      'test -f fix || { echo needs "the" fix; exit 1; }',
    ];
    const inherited = ['/bin/sh', '-c', 'echo broken on the target; exit 1'];
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
      providerOverrides: { mergeQueue: { checks: [check, inherited] } },
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        provider: 'claude',
        title: 'Repair checks',
        prompt: 'Repair it',
        mode: 'rw',
        maxAttempts: 1,
        baseRef: candidate,
        metadata: { mergeHead: candidate, repairFrom: base, checks: [check] },
      },
      { by: 'merge-queue' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    const branch = `vespiary/${job.id}`;
    const pushed = git(source, ['branch', '--list', branch]);
    const seen = await readFile(log, 'utf8');
    if (outcome === 'exhausted') {
      assert.equal(pushed, '');
      assert.equal(done.state, 'failed');
      assert.match(done.error ?? '', /blocked: gate failing.*needs the fix/s);
      return;
    }
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.ok(pushed);
    assert.match(seen, /here and commits only if it passes/);
    assert.doesNotMatch(seen, /broken on the target/);
    const changed = git(source, ['diff', '--name-only', base, branch]);
    assert.deepEqual(changed.split('\n'), ['attempt', 'bad', 'fix']);
    assert.equal(
      git(source, ['rev-list', '--count', `${base}..${branch}`]),
      '1'
    );
  });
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

for (const [
  list,
  enabled,
  { own, baseRef, literal } = {},
] of /** @type {[string,boolean,{own?:boolean,baseRef?:string,literal?:boolean}?][]} */ ([
  ['jobChecks', true],
  ['checks', false],
  ['jobChecks', true, { own: true }],
  ['checks', true, { baseRef: 'origin/main', literal: true }],
  ['checks', true, { baseRef: 'origin/main' }],
  ['jobChecks', true, { baseRef: 'refs/remotes/origin/main', literal: true }],
])) {
  it(`runs ${list} and says so when the merge queue is ${enabled ? 'on' : 'off'} (${baseRef ?? 'default'}, literal branch ${Boolean(literal)})${own ? ', with the checks of its node' : ''}`, async t => {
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
    if (own) {
      // A satellite's lease carries what its own settings add.
      const { queue } = h.services;
      const lease = queue.lease;
      t.mock.method(queue, 'lease', async (/** @type {any} */ request) => {
        const leased = await lease(request);
        return leased && { ...leased, ownChecks: [command('own')] };
      });
    }
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const commands = await readFile(ran, 'utf8');
    assert.equal(commands, own ? `${list}\nown\n` : `${list}\n`);
    assert.equal(done.metadata.gatePassed, true);
    assert.equal(done.metadata.gateChecks, list);
    assert.equal(done.metadata.gateCommit, done.metadata.commit);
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

for (const decision of ['ignore', 'defer']) {
  it(`records a job's ${decision} decision about a known failure`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await writeFile(
      h.linesFile,
      claudeStream(
        `Known check 1: ${decision} because the failing module is unchanged.`
      )
    );
    const command = [
      process.execPath,
      '-e',
      `console.log('<testsuite><testcase file="test.js" name="old"><failure message="oops"/></testcase></testsuite>');process.exitCode=1`,
    ];
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      providerOverrides: {
        mergeQueue: {
          checks: [command],
          checkReaders: [{ command, reader: 'junit' }],
          firstFixModel: 'claude:other',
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
    assert.equal(
      done.state,
      decision === 'ignore' ? 'succeeded' : 'failed',
      done.error ?? ''
    );
    const fixes = await h.services.usage.summary({ by: 'fix', jobId: job.id });
    assert.deepEqual(fixes, []);
    assert.match(done.metadata.checkRuns.at(-1).decision, new RegExp(decision));
    assert.match(checkNote(done.metadata.checkRuns), new RegExp(decision));
    const page = await h.services.followups.list(
      { projects: null, private: true },
      { for: 'checks', limit: 10 }
    );
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].rule, 'known-check');
  });
}

it('records a flaky Node test on the job and tells the reviewer', async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const marker = join(h.paths.home, 'runs');
  await writeFile(
    join(source, 'check.test.mjs'),
    `
 import {it} from 'node:test';
 import {appendFileSync,readFileSync} from 'node:fs';
 const path=${JSON.stringify(marker)};
 it('sometimes fails',()=>{
 appendFileSync(path,'x');
 if(readFileSync(path,'utf8')==='xx')throw Error('intermittent');
 });
 `
  );
  git(source, ['add', 'check.test.mjs']);
  git(source, ['commit', '-qm', 'add tests']);
  const command = [
    process.execPath,
    '--test',
    '--test-reporter=junit',
    'check.test.mjs',
  ];
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    providerOverrides: {
      mergeQueue: {
        checks: [command],
        checkReaders: [{ command, reader: 'node' }],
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
  assert.deepEqual(
    done.metadata.checkRuns.map((/** @type {any} */ r) => r.state),
    ['target', 'retry', 'flaky']
  );
  const result = await h.services.jobs.readResult(job.id);
  assert.match(String(result), /flaky.*sometimes fails/);
});

// Expressions of the check, which prints the report.
const ONE = `'<testsuite><testcase file="a" name="one"/></testsuite>'`;
const CUT = `'<testsuite>'`;
const EMPTY = `'<testsuite>' + ' '.repeat(5 << 20) + '</testsuite>'`;
const HUGE = `'<testsuite>' + ' '.repeat(${XML_LIMIT}) + '</testsuite>'`;
for (const [why, target, candidate, expected] of /** @type {const} */ ([
  ['passes as before without a target report', CUT, ONE, 'succeeded'],
  ['stops on a cut-off report of the change', ONE, CUT, 'failed'],
  ['stops on an empty report within the XML limit', ONE, EMPTY, 'failed'],
  ['passes as before when a report is too big', ONE, HUGE, 'succeeded'],
])) {
  it(why, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const marker = JSON.stringify(join(h.paths.home, 'ran'));
    const command = [
      process.execPath,
      '-e',
      `const fs=require('node:fs'); process.stdout.write(fs.existsSync(${marker}) ? ${candidate} : ${target}); fs.writeFileSync(${marker},'x')`,
    ];
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      providerOverrides: {
        mergeQueue: {
          checks: [command],
          checkReaders: [{ command, reader: 'junit' }],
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
    assert.equal(done.state, expected, done.error ?? '');
  });
}

for (const provider of ['claude', 'codex']) {
  it(`binds the first fix with ${provider} to the ordinary checked commit`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const command = join(h.paths.home, 'provider');
    await writeFile(
      command,
      `#!/bin/sh
case "$1" in
 --version) echo '9.9.9 (fake)'; exit ;;
 auth) echo '{"loggedIn":true}'; exit ;;
 login) echo "Logged in"; exit ;;
esac
cat >/dev/null
test -z "$VESPIARY_FIX_ENV" || exit 4
if test "$1" = exec; then
 test "$OTHER_PROVIDER" = yes && test -z "$FAKE_AGENT_LINES_FILE" || exit 5
 echo good > README.md
 echo '{"type":"turn.completed","usage":{"input_tokens":31}}'
 exit 0
fi
test -z "$OTHER_PROVIDER" || exit 6
case "$*" in
 *other*) echo good > README.md ;;
 *) echo bad > README.md ;;
esac
cat '${h.linesFile}'
`,
      { mode: 0o700 }
    );
    await h.services.settings.update('providers', {
      claude: { command },
      codex: { command, env: { OTHER_PROVIDER: 'yes' } },
    });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      pushBranches: true,
      providerOverrides: {
        mergeQueue: {
          checks: [['grep', 'good', 'README.md']],
          firstFixModel: `${provider}:other`,
        },
      },
    });
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        provider: 'claude',
        title: 'work',
        prompt: 'edit',
        maxAttempts: 1,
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
    assert.equal(done.metadata.gatePassed, true);
    assert.equal(
      done.metadata.gateCommit,
      git(source, ['rev-parse', `vespiary/${job.id}`])
    );
    const rows = await h.services.usage.summary({ by: 'fix', jobId: job.id });
    assert.equal(rows[0].passed, 1);
    assert.equal(rows[0].key, `demo / ${provider}:other`);
    if (provider === 'claude') {
      assert.equal(rows[0].costUsd, 0.25);
    } else {
      assert.equal(rows[0].inputTokens, 31);
    }
  });
}

/** Runs an author whose check fails first, and a first fix with another model.
 * @param {string} provider - CLI of both
 * @param {{first:string,fix?:string,resume:string,spent?:boolean}} turns - Shell of each turn, after which it reports success
 * @param {string} report - What each turn prints
 * @returns {Promise<{status:any,stderr:string,output:string,turns:string}>} What the run left */
async function firstFixRun(
  provider,
  { first, fix = 'true', resume, spent },
  report
) {
  const root = await createSourceRepo();
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-first-'));
  const home = dir.path;
  const files = createPaths(home).job('gate');
  await mkdir(files.scratch, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home };
  const command = join(home, 'provider');
  await writeFile(
    command,
    `#!/bin/sh
echo "$1" >> '${home}/turns'
case "$1" in
 first) ${first} ;;
 fix) ${fix} ;;
 resume) cat > '${home}/prompt'; ${resume} ;;
esac
cat <<'END'
${report}
END
`,
    { mode: 0o700 }
  );
  const gate = gateSpec(
    [['grep', '-q', 'good', 'work']],
    ['resume', 'VESPIARY_RESUME_SESSION'],
    env,
    root
  );
  const invocation = {
    provider,
    parser: provider,
    model: 'other',
    command,
    args: ['fix'],
    accountId: null,
  };
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId: 'gate',
    attempt: 'first',
    provider,
    parser: provider,
    model: 'author',
    command,
    args: ['first'],
    cwd: root,
    workspaceRoot: root,
    stdin: 'ignore',
    timeoutMs: 20_000,
    gate: {
      ...gate,
      firstFix: { target: `${provider}:other`, spent, invocation },
    },
  });
  await runExecWrapper({ home, jobId: 'gate', env });
  const turns = await readFile(join(home, 'turns'), 'utf8');
  const status = await readJson(files.status, null);
  const stderr = await readFile(files.stderr, 'utf8');
  const output = await readFile(files.output, 'utf8');
  return {
    status,
    stderr,
    output,
    turns: turns.trim().replaceAll('\n', ' '),
  };
}

it('does not judge the author by what the first fix printed', async () => {
  const denied = 'permission required: Bash(npm test)';
  const run = await firstFixRun(
    'grok',
    {
      first: 'echo bad > work',
      fix: `echo '${denied}' >&2`,
      resume: 'echo good > work; echo author >&2',
    },
    '{"type":"end","stopReason":"end_turn","sessionId":"s1"}'
  );
  assert.equal(run.turns, 'first fix resume');
  assert.equal(run.status.reason, 'exit', run.status.error);
  assert.equal(run.status.gatePassed, true);
  // The daemon reads the provider's refusals from this log.
  assert.equal(run.stderr, 'author\n');
  assert.ok(run.output.includes(denied));
});

/** @param {number} used - Tokens of the turn
 * @param {string} thread - Session
 * @returns {string} Shell that reports it */
const codexTurn = (used, thread) =>
  `echo '{"type":"thread.started","thread_id":"${thread}"}'; echo '{"type":"turn.completed","usage":{"input_tokens":${used}}}'`;

it('counts a Codex session once when the author ends without a report', async () => {
  const day = 'sessions/2026/12/17';
  /** @param {number} total - Session total
   * @param {string} thread - Session
   * @returns {string} Shell that logs it */
  const logTotal = (total, thread) =>
    `mkdir -p "$CODEX_HOME/${day}"; echo '${JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: total, output_tokens: 0 } },
      },
    })}' >> "$CODEX_HOME/${day}/rollout-2026-12-17T10-00-00-${thread}.jsonl"`;
  const { status } = await firstFixRun(
    'codex',
    {
      first: `echo bad > work; ${logTotal(100, 'thread')}; ${codexTurn(100, 'thread')}`,
      fix: `${logTotal(7, 'other')}; ${codexTurn(7, 'other')}`,
      resume: `echo '{"type":"turn_context","payload":{"model":"named"}}' >> "$CODEX_HOME/${day}/rollout-2026-12-17T10-00-00-thread.jsonl"; ${logTotal(105, 'thread')}; exit 1`,
    },
    ''
  );
  assert.deepEqual(
    status.usage.map((/** @type {any} */ row) => [row.model, row.inputTokens]),
    [
      ['named', 100],
      ['other', 7],
      ['named', 5],
    ]
  );
});

it('checks again after a first fix edits one of many untracked files', async () => {
  const run = await firstFixRun(
    'claude',
    {
      first: 'for i in $(seq 10 49); do echo x > "a$i"; done; echo bad > work',
      fix: 'echo good > work',
      resume: 'true',
    },
    claudeStream('done')
  );
  assert.equal(run.turns, 'first fix');
  assert.equal(run.status.gatePassed, true);
  assert.equal(run.status.usage[1].fix.passed, true);
});

it('counts no fallback in a run without a first fix', async () => {
  const run = await firstFixRun(
    'claude',
    { first: 'echo bad > work', resume: 'echo good > work', spent: true },
    claudeStream('done')
  );
  assert.equal(run.turns, 'first resume');
  assert.equal(run.status.gatePassed, true);
  assert.ok(run.status.usage.length > 0);
  for (const row of run.status.usage) {
    assert.equal(row.fix, undefined);
  }
});

/** @param {any} job - Lease
 * @returns {Promise<boolean|undefined>} Whether its first fix is used up */
const spent = async job => {
  /** @type {any} */
  const gate = { commands: [['true']] };
  await prepareFix(
    /** @type {any} */ ({}),
    /** @type {any} */ ({
      state: { job: { ...job, agent: {}, firstFixModel: 'claude:other' } },
    }),
    /** @type {any} */ ({}),
    /** @type {any} */ ({ gate, resolved: { workspace: { isGit: true } } })
  );
  return gate.firstFix.spent;
};

for (const [createdBy, expected] of /** @type {const} */ ([
  ['test', true],
  ['merge-queue', true],
  ['a rerun of another job', false],
])) {
  it(`gives a job one first fix although a free retry follows (${createdBy})`, async t => {
    const h = await createExecutorHarness();
    t.after(() => h.cleanup());
    const source = await createSourceRepo();
    h.track(source);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
    });
    const { queue } = h.services;
    const { nodeId } = h.ctx;
    await queue.enqueue(
      { project: 'demo', provider: 'claude', title: 'work', prompt: 'edit' },
      { by: createdBy }
    );
    const first = await queue.lease({ nodeId, capacity: 1 });
    assert.ok(first);
    const before = await spent(first);
    assert.equal(before, false);
    await queue.markRunning(first.id, first.leaseToken, {});
    await queue.fail(first.id, first.leaseToken, {
      error: 'ran out of memory',
      memory: { peak: 1, oom: true },
    });
    const second = await queue.lease({ nodeId, capacity: 1 });
    assert.ok(second);
    assert.equal(second.attempts, 0);
    const again = createdBy.startsWith('a rerun')
      ? { ...second, id: 'j_other' }
      : second;
    const after = await spent(again);
    assert.equal(after, expected);
  });
}
