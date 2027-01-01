/** @import { Job as JobType } from '#services/models.d.ts' */
/** @import { Executor } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { withTimeout } from '#core/schedule.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { WAIT_TIMEOUT_MS } from '#test/constants.mjs';
import {
  waitForStateRemoval,
  createExecutorHarness as harness,
  createSourceRepo,
  git,
  isAlive,
  waitForState,
} from '#test/executor.mjs';
import { sandboxProblem, useTestJail } from '#test/git-jail.mjs';
import { skipUnless, useFixtureUmask } from '#test/host.mjs';
import {
  createFakeRemote,
  FAKE_HOST_KEY,
  FAKE_PRIVATE_KEY,
} from '#test/remote.mjs';
import { socketPath } from '#test/socket.mjs';
import { runSqlitePeer } from '#test/sqlite-peer.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { JAIL_RETRY_MS, STOP_FILE } from '../constants.mjs';
import { dropJail, useJail } from '../git-jail/index.mjs';
import { stateFile } from '../state.mjs';
import {
  spawnLauncher,
  LAUNCHER_PATHNAME,
} from './fixtures/agent-launcher.mjs';
import { claudeLogin } from './fixtures/logins.mjs';

// The fake launcher shares the host's real agent slice on a Vespiary runner.
// Keep unrelated jobs' PSI out of the simulated host's admission decisions.
const createExecutorHarness = async () => {
  const h = await harness({ isolated: true });
  await h.services.settings.update('swarm', { memory: { pressureAvg10: 100 } });
  return h;
};

/**
 * Socket activation as `vespiary-agent.socket` (Accept=yes) does it: one
 * launcher process per connection, with the connection as its stdin. It runs as
 * the test's own user, which the executor is told is the agent user.
 * @param {string} socket
 * @param {string} home
 * @returns {Promise<Server>}
 */
async function startAgentLauncher(socket, home) {
  const server = createServer(connection => {
    const child = spawnLauncher(
      connection,
      [LAUNCHER_PATHNAME, home],
      'inherit',
      { detached: true }
    );
    child.once('spawn', () => connection.destroy());
    child.unref();
  });
  server.listen(socket);
  await once(server, 'listening');
  return server;
}

/**
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @param {Record<string, string>} agentEnv
 * @returns {Promise<JobType>}
 */
async function enqueueJob(h, agentEnv) {
  const source = await createSourceRepo();
  h.track(source);
  await h.agentEnv(agentEnv);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  return h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Isolated',
      prompt: 'x',
      provider: 'claude',
      maxAttempts: 1,
    },
    { by: 'test' }
  );
}

const sandboxed =
  spawnSync(
    '/usr/bin/bwrap',
    [
      '--unshare-all',
      ...['/usr', '/bin', '/lib', '/lib64'].flatMap(dir => [
        '--ro-bind-try',
        dir,
        dir,
      ]),
      // As the hook sandbox mounts it: a sandbox around this one can refuse it.
      '--proc',
      '/proc',
      '/usr/bin/true',
    ],
    { timeout: 5000, env: {} }
  ).status === 0;

// A job can read its own descriptors even when /proc uses host PIDs.
const fdInfo = await readFile('/proc/self/fdinfo/0', 'utf8').catch(() => null);
const lockSkip =
  process.platform === 'linux'
    ? skipUnless(
        fdInfo !== null,
        'requires readable /proc/self/fdinfo for SQLite locks'
      )
    : 'requires Linux SQLite lock inspection';

/**
 * Subscribe before reading so even a job that finishes during setup is seen.
 * @param {ExecutorHarness} h - Local event source
 * @param {string} id - Job being exercised
 * @param {'running'|'succeeded'} [target] - Expected transition
 * @returns {Promise<JobType>}
 */
async function waitForJob(h, id, target = 'succeeded') {
  const terminal = ['succeeded', 'failed', 'parked', 'cancelled'];
  const { promise, resolve } = Promise.withResolvers();
  const off = h.events.on('job.*', event => {
    if (event.subjectId !== id) {
      return;
    }
    if (
      (target === 'running' && event.type === 'job.started') ||
      terminal.some(state => event.type === `job.${state}`)
    ) {
      resolve(true);
    }
  });
  try {
    let job = await h.services.jobs.get(id);
    if (job.state !== target && !terminal.includes(job.state)) {
      await withTimeout(promise, WAIT_TIMEOUT_MS);
      job = await h.services.jobs.get(id);
    }
    assert.equal(
      job.state,
      target,
      `waiting for isolated job ${id} to reach ${target} (last state ${job.state}) ${job.error ?? ''}`
    );
    return job;
  } finally {
    off();
  }
}

/** @import {ExecutorHarness} from '#test/types.d.ts' */
/** @import {TestContext} from 'node:test' */
/** @import {Server} from 'node:net' */
/** Release the launcher resources in the order this suite requires.
 * @param {TestContext} t - Owning test
 * @param {ExecutorHarness} h - Harness
 * @param {ReturnType<ExecutorHarness['executor']>} executor - Worker
 * @param {{server:Server,umask:number}} resources - Server and previous mask
 */
const cleanupLaunch = (t, h, executor, { server, umask }) => {
  t.after(async () => {
    await executor.stop();
    server.close();
    process.umask(umask);
    await h.cleanup();
  });
};
/** Poll readiness after each poke while the sandbox changes.
 * @param {ReturnType<ExecutorHarness['executor']>} executor - Worker
 * @returns {Promise<void>}
 */
const waitForReady = executor =>
  waitUntil(async () => {
    await executor.poke();
    const { ready } = await executor.status();
    return ready;
  });
/** Poll readiness after each check while the sandbox changes.
 * @param {ReturnType<ExecutorHarness['executor']>} executor - Worker
 * @returns {Promise<void>}
 */
const waitForUnavailable = executor =>
  waitUntil(async () => {
    await executor.check();
    const { ready } = await executor.status();
    return !ready;
  });
describe('isolated executor (executor.agentUser)', () => {
  useFixtureUmask();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;

  it('runs a job through the agent launcher and shares only what the agent needs', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    await h.services.settings.update('mergeQueue', {
      checks: [
        [
          '/bin/sh',
          '-c',
          'GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git status --porcelain',
        ],
      ],
    });
    const old = h.paths.repo('old');
    await mkdir(old, { recursive: true, mode: 0o770 });
    const job = await enqueueJob(h, {});
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    const done = await waitForJob(h, job.id);
    assert.equal(done.metadata.launcher, 'isolated');
    const { mode } = await stat(old);
    assert.equal(mode & 0o7777, 0o1700, 'no job gets into an unfinished clone');
    assert.equal(done.metadata.gatePassed, true);
    const jobDir = await stat(h.paths.job(job.id).dir);
    assert.equal(
      jobDir.mode & 0o7777,
      0o1770,
      "the agent writes its files there but cannot replace the daemon's"
    );
    const home = await stat(h.paths.home);
    assert.equal(
      home.mode & 0o777,
      0o710,
      "the agent's group may pass through the home, not list it"
    );
  });

  it(
    "runs a Codex job that writes in the executor's sandbox, without other jobs",
    { skip: !sandboxed && 'requires Bubblewrap with user namespaces' },
    async t => {
      const h = await createExecutorHarness();
      const socket = socketPath(h.paths.home, 'launch.sock');
      const server = await startAgentLauncher(socket, h.paths.home);
      const source = await createSourceRepo();
      h.track(source);
      const umask = process.umask(0o007);
      const executor = h.executor({ isolation: { socket, uid } });
      cleanupLaunch(t, h, executor, { server, umask });
      const other = h.paths.job('other').dir;
      const otherTree = h.paths.worktree('writes', 'other');
      const otherClone = h.paths.repo('other');
      const accounts = join(h.paths.home, 'accounts');
      for (const dir of [other, otherTree, otherClone, accounts]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'secret'), 'not yours');
      }
      const command = join(h.paths.home, 'bin/codex');
      await writeFile(
        command,
        `#!/bin/sh
case "$1" in
  --version) echo 'codex-cli 9.9.9'; exit ;;
  login) echo 'Logged in using ChatGPT'; exit ;;
esac
cat > /dev/null
report=found
may() { if ( eval "$1" ) 2>/dev/null; then echo "$2" >> $report; fi; }
: > $report
echo "$@" > argv
may 'test -e ${other}' 'sees another job'
may 'test -e ${otherTree}' 'sees another worktree'
may 'test -e ${otherClone}' 'sees another clone'
may 'test -e ${accounts}/secret' 'sees the accounts'
may 'echo x > ${h.paths.home}/new' 'writes the home'
may 'echo x > "$TMPDIR/../new"' 'writes its job folder'
may 'echo x >> .git' 'writes .git'
may 'echo x > "$(git rev-parse --git-dir)/new"' 'writes the git directory'
may 'git commit --allow-empty -qm x' 'commits'
may 'echo x > "$TMPDIR/new"' 'writes its scratch'
may 'git log -1 --format=%H' 'reads history'
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"done"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
`,
        { mode: 0o700 }
      );
      await h.services.settings.update('providers', { codex: { command } });
      await h.services.projects.create({
        name: 'writes',
        sourceKind: 'git',
        source: `file://${source}`,
      });
      const job = await h.services.queue.enqueue(
        {
          project: 'writes',
          title: 'Work',
          prompt: 'x',
          provider: 'codex',
          maxAttempts: 1,
        },
        { by: 'test' }
      );
      await executor.start();
      await waitForJob(h, job.id);
      const root = h.paths.worktree('writes', job.id);
      const argv = await readFile(join(root, 'argv'), 'utf8');
      const found = await readFile(join(root, 'found'), 'utf8');

      assert.match(argv, /--sandbox danger-full-access/);
      assert.deepEqual(found.trim().split('\n'), [
        'writes its scratch',
        'reads history',
      ]);
    }
  );

  for (const outcome of ['repaired', 'exhausted']) {
    it(
      `publishes nothing until the push hook passes: ${outcome}`,
      { skip: !sandboxed && 'requires Bubblewrap with user namespaces' },
      async t => {
        const h = await createExecutorHarness();
        const socket = socketPath(h.paths.home, 'launch.sock');
        const server = await startAgentLauncher(socket, h.paths.home);
        const source = await createSourceRepo();
        h.track(source);
        const umask = process.umask(0o007);
        const executor = h.executor({ isolation: { socket, uid } });
        t.after(async () => {
          await executor.stop();
          server.close();
          process.umask(umask);
          await h.cleanup();
        });
        const command = join(h.paths.home, 'bin/provider');
        const log = join(h.paths.home, 'log');
        await writeFile(
          command,
          `#!/bin/sh
case "$1" in
  --version) echo '9.9.9 (fake)'; exit ;;
  auth) echo '{"loggedIn": true}'; exit ;;
esac
cat >> '${log}'
echo turn >> work
if grep -q 'hook says no' '${log}'; then
  ${outcome === 'repaired' ? 'touch ready' : 'true'}
fi
cat '${h.linesFile}'
`,
          { mode: 0o700 }
        );
        await h.services.settings.update('providers', { claude: { command } });
        const hook = [
          'sh',
          '-c',
          'test -f ready || { echo hook says "no"; false; }',
        ];
        await h.services.projects.create({
          name: 'hooks',
          sourceKind: 'git',
          source: `file://${source}`,
          pushBranches: true,
          providerOverrides: {
            gitPolicy: {
              prePush: [
                { command: hook },
                { command: ['false'], failure: 'warn' },
              ],
            },
          },
        });
        const job = await h.services.queue.enqueue(
          {
            project: 'hooks',
            title: 'Work',
            prompt: 'x',
            provider: 'claude',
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
        const branch = `vespiary/${job.id}`;
        const pushed = git(source, ['branch', '--list', branch]);
        const root = h.paths.worktree('hooks', job.id);
        const commits = git(root, ['rev-list', '--count', 'HEAD']);
        if (outcome === 'exhausted') {
          assert.equal(done.state, 'failed');
          assert.match(
            done.error ?? '',
            /blocked: gate failing.*hook says no/s
          );
          assert.equal(pushed, '');
          assert.equal(commits, '1');
          return;
        }
        assert.equal(done.state, 'succeeded', done.error ?? '');
        assert.ok(pushed);
        assert.equal(commits, '2');
        assert.equal(git(source, ['show', `${branch}:work`]), 'turn\nturn');
        const seen = await readFile(log, 'utf8');
        assert.match(
          seen,
          /runs `sh -c '.*'` here and commits only if it passes/
        );
        // Hooks are no project checks, which a review may count on.
        assert.equal(done.metadata.gatePassed, false);
      }
    );
  }

  it('gives the review of a file project its own repository until it ends', async t => {
    const h = await createExecutorHarness();
    const missing = await sandboxProblem(h.paths);
    const remote = await createFakeRemote();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const umask = process.umask(0o007);
    const executor = h.executor({
      isolation: { socket, uid },
      sourceTools: remote.tools,
    });
    t.after(async () => {
      await executor.stop();
      server.close();
      process.umask(umask);
      await remote[Symbol.asyncDispose]();
      await h.cleanup();
    });
    if (missing) {
      t.skip(missing);
      return;
    }
    await mkdir(join(remote.dir, 'www'));
    await writeFile(join(remote.dir, 'www', 'index.html'), 'v1\n');
    await h.services.fileRemotes.create({
      name: 'web',
      kind: 'sftp',
      host: 'files.example',
      user: 'deploy',
      privateKey: FAKE_PRIVATE_KEY,
    });
    const [type = '', key = ''] = FAKE_HOST_KEY.split(' ');
    await h.services.fileRemotes.pin('web', {
      key: { type, key, fingerprint: 'SHA256:test' },
      by: 'test',
    });
    await h.services.projects.create({
      name: 'site',
      sourceKind: 'sftp',
      remote: 'web',
      source: 'www',
      setupCommand: 'echo v2 > index.html',
    });
    const input = {
      project: 'site',
      title: 'Edit',
      prompt: 'p',
      provider: /** @type {const} */ ('claude'),
      maxAttempts: 1,
    };
    const work = await h.services.queue.enqueue(input, { by: 'test' });
    await executor.start();
    await waitForJob(h, work.id);
    const prompt = await readFile(h.paths.job(work.id).prompt, 'utf8');
    assert.match(prompt, /Git commands fail in this folder/);

    const review = await h.services.queue.enqueue(
      { ...input, kind: 'review', mode: 'ro', parentId: work.id },
      { by: 'test' }
    );
    const history = join(h.paths.job(review.id).dir, 'history.git');
    const pointer = join(h.paths.worktree('site', review.id), '.git');
    // While it runs: once it is done, the folder gets its own back.
    await waitUntil(
      async () => {
        const named = await readFile(pointer, 'utf8').catch(() => '');
        return named === `gitdir: ${history}\n`;
      },
      { what: 'the repository of the review' }
    );
    await waitForJob(h, review.id);
    await waitUntil(async () => {
      const left = await pathExists(history);
      return !left;
    });
  });

  it('lends a job its own account home and keeps only the login it refreshed', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const refreshed = claudeLogin('second', { at: 5, now: h.clock.now() });
    const account = await reviewedAccount(h.services, {
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    const own = accountHome(h.paths.home, account.id);
    await mkdir(own, { recursive: true, mode: 0o700 });
    await writeFile(
      join(own, '.credentials.json'),
      claudeLogin('first', { now: h.clock.now() })
    );
    const job = await enqueueJob(h, { FAKE_AGENT_LOGIN: refreshed });
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    await waitForJob(h, job.id);
    const login = await readFile(join(own, '.credentials.json'), 'utf8');
    assert.equal(login, refreshed);
    const planted = await pathExists(join(own, 'settings.json'));
    assert.equal(planted, false, 'nothing but the login comes back');
    const ownHome = await stat(own);
    assert.equal(
      ownHome.mode & 0o077,
      0,
      "the account's own home stays the daemon's"
    );
    await waitUntil(
      async () => {
        const left = await pathExists(join(h.paths.job(job.id).dir, 'account'));
        return !left;
      },
      { what: "the job's account home to be removed" }
    );
  });

  it('runs a job again whose login was renewed elsewhere, and blames the account only for its own', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const account = await reviewedAccount(h.services, {
      provider: 'claude',
      label: 'login',
      authKind: 'cli_login',
    });
    const own = join(
      accountHome(h.paths.home, account.id),
      '.credentials.json'
    );
    await mkdir(dirname(own), { recursive: true, mode: 0o700 });
    await writeFile(own, claudeLogin('first', { now: h.clock.now() }));
    const lines = join(h.paths.home, 'stream.jsonl');
    const result =
      'Failed to authenticate: OAuth session expired and could not be refreshed';
    const refusal = { type: 'result', is_error: true, result };
    await writeFile(lines, `${JSON.stringify(refusal)}\n`);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    const cleared = '{"claudeAiOauth":{"accessToken":"","refreshToken":""}}';
    const job = await enqueueJob(h, {
      FAKE_AGENT_LOGIN: cleared,
      FAKE_AGENT_LINES_FILE: lines,
      FAKE_AGENT_PAUSE_FILE: pause,
      FAKE_AGENT_EXIT: '1',
    });
    /** @type {{ error: string, lastError: string | null }[]} */
    const refusals = [];
    const { queue, accounts } = h.services;
    const fail = queue.fail.bind(queue);
    queue.fail = async (id, token, failure) => {
      const { lastError } = await accounts.get(account.id);
      refusals.push({ error: failure.error, lastError });
      return fail(id, token, failure);
    };
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    const copy = join(h.paths.job(job.id).dir, 'account', '.credentials.json');
    await waitUntil(
      async () => {
        const text = await readFile(copy, 'utf8').catch(() => '');
        return text === cleared;
      },
      { what: 'the CLI to clear its login' }
    );
    const renewed = claudeLogin('orchestrator', {
      at: 5,
      now: h.clock.now(),
    });
    await writeFile(own, renewed);
    await waitUntil(
      async () => {
        const text = await readFile(copy, 'utf8').catch(() => '');
        return text === renewed;
      },
      { what: 'the running job to get the renewed login' }
    );
    await rm(pause);
    await waitUntil(() => refusals.length > 1, { what: 'the second refusal' });

    const [first, second] = refusals;
    assert.match(first.error, /^the account's login was renewed while the job/);
    assert.match(first.error, /OAuth session expired/);
    assert.equal(first.lastError, null);
    assert.match(second.error, /^the account is signed out: /);
    assert.equal(second.lastError, 'Authentication failed');
    const login = await readFile(own, 'utf8');
    assert.equal(login, renewed);
    const done = await h.services.jobs.get(job.id);
    assert.equal(done.attempts, 0);
  });

  it('runs its git in a shared clone with the git dir pinned, whatever an agent adds to it', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const source = await createSourceRepo();
    h.track(source);
    const elsewhere = await createSourceRepo();
    h.track(elsewhere);
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await h.services.projects.create({
      name: 'cloned',
      sourceKind: 'git',
      source: `file://${source}`,
    });
    const enqueue = () =>
      h.services.queue.enqueue(
        {
          project: 'cloned',
          title: 'Clone',
          prompt: 'x',
          provider: 'claude',
          maxAttempts: 1,
        },
        { by: 'test' }
      );
    await executor.start();
    const first = await enqueue();
    await waitForJob(h, first.id);
    const repoDir = h.paths.repo('cloned');
    const repo = await stat(repoDir);
    assert.equal(
      repo.mode & 0o020,
      0,
      "the group cannot swap the clone's .git"
    );
    // A `commondir` the agent's group may add to the sticky git dir would send
    // the daemon's fetch to its own repo.
    await writeFile(
      join(repoDir, '.git', 'commondir'),
      `${join(elsewhere, '.git')}\n`
    );
    const second = await enqueue();
    await executor.poke();
    await waitForJob(h, second.id);
  });

  it('cancels an isolated job through its stop file', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    const job = await enqueueJob(h, { FAKE_AGENT_PAUSE_FILE: pause });
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    await waitForJob(h, job.id, 'running');
    /** @type {number | null} */
    let agentPid = null;
    await waitUntil(
      async () => {
        const status = await executor.status();
        agentPid = status.jobs[0]?.agentPid ?? null;
        return agentPid !== null;
      },
      { what: "the agent's pid" }
    );
    const pidText = await readFile(h.paths.job(job.id).pidfile, 'utf8');
    const wrapperPid = Number(JSON.parse(pidText).pid);
    await h.services.queue.cancel(job.id, { by: 'test' });
    await waitUntil(
      () => pathExists(join(h.paths.job(job.id).dir, STOP_FILE)),
      { what: 'the stop request' }
    );
    await waitUntil(async () => !isAlive(/** @type {number} */ (agentPid)), {
      what: 'the agent to stop',
    });
    // The wrapper outlives its agent to clear scratch and write status.json,
    // and the executor then cleans the job up: removing the home under either
    // fails the cleanup with ENOTEMPTY. The job is cancelled in the store from
    // the start, so only the executor's state file shows that it is done.
    await waitUntil(async () => !isAlive(wrapperPid), {
      what: 'the wrapper to exit',
    });
    await waitForStateRemoval(stateFile(h.paths, job.id), {
      what: 'the executor to clean up',
    });
  });

  it('fails a job and keeps its work when its project folder got a sparse checkout meanwhile', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    const job = await enqueueJob(h, { FAKE_AGENT_PAUSE_FILE: pause });
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    await waitForJob(h, job.id, 'running');

    // Git runs a command of the job if it reads the settings in its git folder.
    const { source } = await h.services.projects.get('demo');
    const worktree = h.paths.worktree('demo', job.id);
    const gitDir = join(source, '.git', 'worktrees', job.id);
    const marker = join(h.paths.home, 'marker');
    await writeFile(join(worktree, 'work.txt'), 'work\n');
    await writeFile(join(worktree, '.gitattributes'), '* filter=own\n');
    await writeFile(
      join(gitDir, 'config.worktree'),
      `[filter "own"]\n\tclean = "touch '${marker}'; cat"\n`
    );
    // With a merge under way, the end of a job stages before it commits.
    const head = git(worktree, ['rev-parse', 'HEAD']);
    await writeFile(join(gitDir, 'MERGE_HEAD'), `${head}\n`);
    git(source, ['sparse-checkout', 'set', '--cone', '.']);
    await rm(pause);

    const done = await waitForState(h.services, job.id, [
      'failed',
      'succeeded',
    ]);
    const ran = await pathExists(marker);
    assert.equal(ran, false, 'git took no command from the worktree');
    assert.equal(done.state, 'failed');
    assert.match(done.error ?? '', /extensions\.worktreeConfig on/);
    assert.ok(done.error?.includes(`stay in ${worktree}.`), done.error ?? '');
    const work = await readFile(join(worktree, 'work.txt'), 'utf8');
    assert.equal(work, 'work\n');
  });

  it('leases nothing while the agent launcher runs as another user than configured', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const job = await enqueueJob(h, {});
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid: uid + 1 } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    const status = await executor.status();
    assert.equal(status.ready, false);
    assert.match(
      String(status.notReady),
      /runs as uid \d+, not as the agent user/,
      'doctor shows why'
    );
    await executor.poke();
    const after = await h.services.jobs.get(job.id);
    assert.equal(after.state, 'queued');
  });

  it('leases nothing and tells the owner once while Git cannot run in its sandbox', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const server = await startAgentLauncher(socket, h.paths.home);
    const job = await enqueueJob(h, {});
    const refused = join(h.paths.home, 'refused');
    await writeFile(
      refused,
      '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n',
      { mode: 0o700 }
    );
    useJail(h.paths, refused);
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    /** @returns {Promise<any[]>} What was raised about it, the oldest first */
    const alerts = async () => {
      const events = await h.services.eventsLog.list({ types: ['alert'] });
      return events
        .map(event => event.data)
        .filter(data => String(data.kind).startsWith('executor.git_sandbox'));
    };
    await executor.start();
    for (let i = 0; i < 5; i++) {
      await executor.poke();
    }
    const status = await executor.status();
    assert.equal(status.ready, false);
    assert.match(
      String(status.notReady),
      /Permission denied; (?:on Ubuntu 24\.04 and later run as root: .*apparmor|prepare the container's host)/
    );
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
    const raised = await alerts();
    assert.equal(raised.length, 1);
    assert.match(raised[0].text, /^No jobs start on /);

    dropJail(h.paths);
    await useTestJail(h.paths);
    await waitForReady(executor);
    const all = await alerts();
    assert.deepEqual(
      all.map(data => data.kind),
      ['executor.git_sandbox', 'executor.git_sandbox_works']
    );
  });

  /**
   * An executor on a machine whose sandbox a test can break and repair.
   *
   * @param {TestContext} t - Cleanup
   * @param {Record<string, string>} agentEnv - For the fake agent
   * @param {string} [said] - What bubblewrap says while it is broken
   * @returns {Promise<{ h: ExecutorHarness; executors: Executor[]; enqueue: () => Promise<JobType>; break: () => void; loseLauncher: () => Promise<void>; findLauncher: () => Promise<void>; repair: () => Promise<void>; alerts: () => Promise<string[]>; }>}
   */
  const breakable = async (
    t,
    agentEnv,
    said = 'setting up uid map: Permission denied'
  ) => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    let server = await startAgentLauncher(socket, h.paths.home);
    const refused = join(h.paths.home, 'refused');
    await writeFile(refused, `#!/bin/sh\necho "bwrap: ${said}" >&2\nexit 1\n`, {
      mode: 0o700,
    });
    const umask = process.umask(0o007);
    const executors = [0, 1].map(() =>
      h.executor({ isolation: { socket, uid } })
    );
    t.after(async () => {
      for (const executor of executors) {
        await executor.stop();
      }
      server.close();
      process.umask(umask);
      await h.cleanup();
    });
    return {
      h,
      executors,
      enqueue: async () => {
        // The owner's repository is not open to the group.
        const shared = process.umask(0o022);
        const job = await enqueueJob(h, agentEnv);
        process.umask(shared);
        return job;
      },
      break: () => useJail(h.paths, refused),
      /** The agent launcher goes away, and with it what a node needs to start jobs. */
      loseLauncher: async () => {
        server.close();
        await once(server, 'close');
        await rm(socket, { force: true });
      },
      findLauncher: async () => {
        server = await startAgentLauncher(socket, h.paths.home);
      },
      repair: async () => {
        dropJail(h.paths);
        await useTestJail(h.paths);
      },
      /** @returns {Promise<string[]>} What was raised, the oldest first */
      alerts: async () => {
        const events = await h.services.eventsLog.list({ types: ['alert'] });
        return events
          .map(event => String(event.data.kind))
          .filter(kind => kind.startsWith('executor.git_sandbox'));
      },
    };
  };

  it('gives a job back without an attempt when the sandbox stops working', async t => {
    const s = await breakable(t, {});
    const [executor] = s.executors;
    await executor.start();
    const before = await executor.status();
    assert.equal(before.ready, true, String(before.notReady));
    s.break();
    const job = await s.enqueue();
    await waitUntil(async () => {
      await executor.poke();
      const { ready } = await executor.status();
      return !ready;
    });
    const { notReady } = await executor.status();
    assert.match(String(notReady), /Permission denied/);
    await waitUntil(async () => {
      const { state } = await s.h.services.jobs.get(job.id);
      return state === 'queued';
    });
    const waiting = await s.h.services.jobs.get(job.id);
    assert.equal(waiting.attempts, 0);
    const raised = await s.alerts();
    assert.deepEqual(raised, ['executor.git_sandbox']);

    await s.repair();
    await waitForReady(executor);
    await waitForJob(s.h, job.id);
  });

  it('keeps finished work, and jobs that run, until the sandbox works again', async t => {
    const pause = join(tmpdir(), `pause-${randomUUID()}`);
    await writeFile(pause, '');
    t.after(() => rm(pause, { force: true }));
    const s = await breakable(t, { FAKE_AGENT_PAUSE_FILE: pause });
    const { services } = s.h;
    const [first, second] = s.executors;
    await first.start();
    const job = await s.enqueue();
    await first.poke();
    await waitForJob(s.h, job.id, 'running');
    await first.stop();

    // A restart where it is broken: the job keeps its lease.
    s.break();
    await second.start();
    const broken = await second.status();
    assert.equal(broken.ready, false);
    assert.deepEqual(
      broken.jobs.map(({ id }) => id),
      [job.id]
    );
    const lease = async () => {
      const row = await s.h.store.get(
        'SELECT lease_expires_at AS at FROM jobs WHERE id = ?',
        [job.id]
      );
      return Number(row?.at);
    };
    const held = await lease();
    s.h.clock.advance(1000);
    await second.beat();
    const renewed = await lease();
    assert.ok(renewed > held, `${renewed} after ${held}`);

    // Its agent ends, and nothing is given up.
    await rm(pause);
    const status = s.h.paths.job(job.id).status;
    await waitUntil(() => pathExists(status));
    for (let i = 0; i < 5; i += 1) {
      await second.check();
    }
    const ended = await services.jobs.get(job.id);
    assert.equal(ended.state, 'running');
    await second.beat();

    await s.repair();
    await waitUntil(async () => {
      await second.poke();
      await second.check();
      const { state } = await services.jobs.get(job.id);
      return state === 'succeeded';
    });
    const done = await services.jobs.get(job.id);
    assert.equal(done.attempts, 0);
    const raised = await s.alerts();
    assert.deepEqual(raised, [
      'executor.git_sandbox',
      'executor.git_sandbox_works',
    ]);
  });

  it('finishes a job that ended on a full disk once there is room', async t => {
    const pause = join(tmpdir(), `pause-${randomUUID()}`);
    await writeFile(pause, '');
    t.after(() => rm(pause, { force: true }));
    const s = await breakable(
      t,
      { FAKE_AGENT_PAUSE_FILE: pause },
      "Can't mkdir /newroot: No space left on device"
    );
    const { services } = s.h;
    const [executor] = s.executors;
    await executor.start();
    const job = await s.enqueue();
    await executor.poke();
    await waitForJob(s.h, job.id, 'running');

    s.break();
    await rm(pause);
    await waitUntil(() => pathExists(s.h.paths.job(job.id).status));
    await waitForUnavailable(executor);
    const full = await executor.status();
    assert.match(
      String(full.notReady),
      /No space left on device; free space on its disk$/
    );
    for (let i = 0; i < 3; i += 1) {
      await executor.check();
    }
    await executor.beat();
    const ended = await services.jobs.get(job.id);
    assert.equal(ended.state, 'running');

    await s.repair();
    await waitUntil(async () => {
      await executor.poke();
      await executor.check();
      const { state } = await services.jobs.get(job.id);
      return state === 'succeeded';
    });
    const done = await services.jobs.get(job.id);
    assert.equal(done.attempts, 0);
  });

  it('finishes a job once Git works, also while the node cannot start jobs', async t => {
    const pause = join(tmpdir(), `pause-${randomUUID()}`);
    await writeFile(pause, '');
    t.after(() => rm(pause, { force: true }));
    const s = await breakable(t, { FAKE_AGENT_PAUSE_FILE: pause });
    const { services } = s.h;
    const [executor] = s.executors;
    await executor.start();
    const job = await s.enqueue();
    await executor.poke();
    await waitForJob(s.h, job.id, 'running');

    // A node asks its launcher only while it is not ready, and the answer
    // takes a while. So the launcher goes first: no answer of an earlier time
    // can come in after the sandbox is repaired and make the node ready.
    await s.loseLauncher();
    s.break();
    await rm(pause);
    await waitUntil(() => pathExists(s.h.paths.job(job.id).status));
    await waitForUnavailable(executor);
    await s.repair();
    await waitUntil(async () => {
      await executor.poke();
      const { notReady } = await executor.status();
      return /launch\.sock/.test(String(notReady));
    });
    for (let i = 0; i < 3; i += 1) {
      await executor.poke();
      await executor.check();
    }
    const waiting = await services.jobs.get(job.id);
    assert.equal(waiting.state, 'running', 'the sandbox is left alone a while');

    s.h.clock.advance(JAIL_RETRY_MS);
    await waitUntil(async () => {
      await executor.check();
      const { state } = await services.jobs.get(job.id);
      return state === 'succeeded';
    });
    const { ready, notReady } = await executor.status();
    assert.equal(ready, false);
    assert.match(String(notReady), /launch\.sock/);
    const done = await services.jobs.get(job.id);
    assert.equal(done.attempts, 0);
  });

  it('stops leasing, and keeps the job, when the launcher is gone at a launch', async t => {
    const s = await breakable(t, {});
    const { h } = s;
    const [executor] = s.executors;
    await executor.start();
    await s.loseLauncher();
    const before = await executor.status();
    assert.equal(before.ready, true, 'a ready node does not ask its launcher');

    const back = Promise.withResolvers();
    t.after(h.events.on('job.requeued', () => back.resolve(true)));
    const job = await s.enqueue();
    await executor.poke();
    await withTimeout(back.promise, WAIT_TIMEOUT_MS);
    const { ready, notReady } = await executor.status();
    assert.equal(ready, false);
    assert.match(String(notReady), /launch\.sock/);
    const kept = await h.services.jobs.get(job.id);
    assert.deepEqual([kept.state, kept.attempts], ['queued', 0]);

    await s.findLauncher();
    await waitUntil(async () => {
      await executor.poke();
      const status = await executor.status();
      return status.ready;
    });
    await waitForJob(h, job.id);
    const done = await h.services.jobs.get(job.id);
    assert.equal(done.attempts, 0);
  });

  it('counts the attempt when only the launch got no answer from the launcher', async t => {
    const h = await createExecutorHarness();
    const socket = socketPath(h.paths.home, 'launch.sock');
    const answer = `${JSON.stringify({ pid: process.pid, startTime: null, uid })}\n`;
    const server = createServer(connection => {
      connection.once('data', chunk => {
        const launch = String(chunk).startsWith('{"op":"launch"');
        connection.end(launch ? '' : answer);
      });
    });
    server.listen(socket);
    await once(server, 'listening');
    const umask = process.umask(0o007);
    const executor = h.executor({ isolation: { socket, uid } });
    cleanupLaunch(t, h, executor, { server, umask });
    await executor.start();
    const parked = Promise.withResolvers();
    t.after(h.events.on('job.parked', () => parked.resolve(true)));
    const shared = process.umask(0o022);
    const job = await enqueueJob(h, {});
    process.umask(shared);
    await executor.poke();
    await withTimeout(parked.promise, WAIT_TIMEOUT_MS);
    const { ready, notReady } = await executor.status();
    assert.equal(ready, true, String(notReady));
    const failed = await h.services.jobs.get(job.id);
    assert.equal(failed.attempts, 1);
    assert.match(String(failed.error), /closed before a reply/);
  });

  it(
    "closes the home without opening the store's files, so SQLite keeps its locks",
    { skip: lockSkip },
    async t => {
      const h = await createExecutorHarness();
      const socket = socketPath(h.paths.home, 'launch.sock');
      const server = await startAgentLauncher(socket, h.paths.home);
      const store = String(h.storePath);
      const umask = process.umask(0o007);
      const executor = h.executor({ isolation: { socket, uid } });
      cleanupLaunch(t, h, executor, { server, umask });
      await h.services.kv.set('test', 'before', 1);
      await executor.start();
      const status = await executor.status();
      assert.equal(status.ready, true, String(status.notReady));
      const files = await h.store.inspectFiles();
      assert.deepEqual(
        files,
        { deleted: [], unlocked: [] },
        'the daemon still holds its locks once ready'
      );
      const mode = await stat(store);
      assert.equal(mode.mode & 0o777, 0o600, 'the store tightened them');

      // What an upgrade runbook's sqlite3 did: another program opens the
      // database, reads, and closes it when it exits.
      const read = await runSqlitePeer(
        store,
        'read',
        "SELECT count(*) AS n FROM kv WHERE namespace = 'test'"
      );
      assert.equal(read.rows?.[0]?.n, 1);
      const wal = await pathExists(`${store}-wal`);
      const shm = await pathExists(`${store}-shm`);
      assert.deepEqual([wal, shm], [true, true], 'its exit deletes neither');
      await h.services.kv.set('test', 'after', 2);
      const seen = await runSqlitePeer(
        store,
        'read',
        "SELECT count(*) AS n FROM kv WHERE namespace = 'test'"
      );
      assert.equal(seen.rows?.[0]?.n, 2, 'later writes reach the database');
    }
  );
});
