import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { socketFetch } from '#core/socket-fetch.mjs';
import { testDaemonSocket } from '#test/daemon-home.mjs';
import { claudeStream, FAKE_AGENT } from '#test/executor.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { AddressInfo } from 'node:net' */

/*
 * The installed product end to end, as separate processes: `vespiary init`, `vespiary daemon`, and the CLI over the
 * daemon's unix socket. The swarm runs the fake agent as Claude Code, detached (never through the user's systemd),
 * with the orchestrator off; every other provider points at a path that does not exist.
 */

const BIN = join(import.meta.dirname, '..', '..', '..', 'bin', 'vespiary.mjs');
const execFileAsync = promisify(execFile);

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** @type {string} */
let dir;
/** @type {string} */
let home;
/** @type {string} */
let url;
/** @type {Record<string, string>} */
let env;
/** @type {ChildProcess | null} */
let daemon = null;
let daemonLog = '';

/**
 * Finds a TCP port nothing listens on, by letting the kernel pick one and
 * releasing it.
 *
 * @returns {Promise<number>} The port
 */
const freePort = async () => {
  await using server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = /** @type {AddressInfo} */ (server.address());
  return address.port;
};

/**
 * Runs the CLI with `--json` against the test home and parses its output; fails
 * the test with the daemon's log if the command fails.
 *
 * @param {string[]} args - CLI arguments
 * @param {{ stdin?: string }} [options] - Text piped to standard input
 * @returns {Promise<any>} The parsed JSON output, or null when there was none
 */
const vespiary = async (args, options = {}) => {
  const child = execFileAsync(process.execPath, [BIN, ...args, '--json'], {
    env,
    cwd: dir,
    timeout: 30_000,
  });
  child.child.stdin?.end(options.stdin);
  try {
    const { stdout } = await child;
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (error) {
    const failed = /** @type {{ stdout?: string, stderr?: string }} */ (error);
    assert.fail(
      `vespiary ${args.join(' ')} failed\n${failed.stderr ?? ''}${failed.stdout ?? ''}\n${daemonLog}`
    );
  }
};

/**
 * Polls `predicate` (a rejection counts as false), failing the test with the
 * daemon's log on timeout.
 *
 * @param {() => Promise<boolean>} predicate - Check against the running daemon
 * @param {string} what - What is awaited, for the failure message
 * @param {number} [timeoutMs] - How long to wait
 * @returns {Promise<void>}
 */
const waitForDaemon = async (predicate, what, timeoutMs = 30_000) => {
  try {
    await waitUntil(() => predicate().catch(() => false), {
      what,
      timeoutMs,
      intervalMs: 100,
    });
  } catch (error) {
    assert.fail(`${/** @type {Error} */ (error).message}\n${daemonLog}`);
  }
};

/**
 * Spawns `vespiary daemon`, collects its output into `daemonLog` and waits
 * until this standalone node has elected itself leader.
 *
 * @returns {Promise<ChildProcess>} The daemon process
 */
const startDaemon = async () => {
  const child = spawn(
    process.execPath,
    ['--import', import.meta.resolve('#test/hook-preload.mjs'), BIN, 'daemon'],
    {
      env,
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stdout?.on('data', chunk => {
    daemonLog += String(chunk);
  });
  child.stderr?.on('data', chunk => {
    daemonLog += String(chunk);
  });
  daemon = child;
  await waitForDaemon(async () => {
    const response = await fetch(`${url}/readyz`);
    if (!response.ok) {
      return false;
    }
    const readiness = await response.json();
    return readiness.leader === true;
  }, 'the standalone daemon to report leadership');
  return child;
};

/**
 * Stops the daemon, if it still runs, and waits for it to exit.
 *
 * @param {NodeJS.Signals} signal - SIGTERM for a clean stop, SIGKILL for a
 * crash
 * @returns {Promise<void>}
 */
const stopDaemon = async signal => {
  const child = daemon;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, 'exit');
  child.kill(signal);
  await exited;
  daemon = null;
};

/**
 * Waits until the job reaches one of `states`. The daemon is asked directly:
 * each run of the CLI starts a program, and one says how the job ended.
 *
 * @param {string} id - Job id
 * @param {string[]} states - Accepted states
 * @param {number} [timeoutMs] - How long to wait
 * @returns {Promise<any>} The job as the CLI shows it
 */
const waitForJob = async (id, states, timeoutMs) => {
  await waitForDaemon(
    async () => {
      const response = await socketFetch(
        env.VESPIARY_SOCKET ?? '',
        `/api/v1/jobs/${id}`,
        { signal: AbortSignal.timeout(5000) }
      );
      const { state } = await response.json();

      return states.includes(state);
    },
    `job ${id} to reach ${states.join(' or ')}`,
    timeoutMs
  );

  return vespiary(['jobs', 'show', id]);
};

describe(
  'vespiary end to end',
  { skip: hasGit ? false : 'git is not installed', timeout: 180_000 },
  () => {
    const resources = new AsyncDisposableStack();
    before(async () => {
      const fixture = await tempDirectory('vsp-e2e-');
      dir = resources.use(fixture).path;
      home = join(dir, 'h');
      await mkdir(home, { mode: 0o700 });
      const socket = await testDaemonSocket(home);
      resources.use(socket);
      const repo = join(dir, 'repo');
      const gitEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      };
      execFileSync('git', ['init', '--quiet', '-b', 'main', repo], {
        env: gitEnv,
      });
      await writeFile(join(repo, 'README.md'), '# demo\n');
      const identity = [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
      ];
      execFileSync('git', [...identity, '-C', repo, 'add', 'README.md'], {
        env: gitEnv,
      });
      execFileSync(
        'git',
        [...identity, '-C', repo, 'commit', '--quiet', '-m', 'init'],
        { env: gitEnv }
      );

      const linesFile = join(dir, 'agent-lines.jsonl');
      await writeFile(linesFile, `${claudeStream('Done: all good.')}\n`);
      const port = await freePort();
      url = `http://127.0.0.1:${port}`;
      // Nothing from the developer's environment: no VESPIARY_* variables, no
      // git or agent configuration.
      env = {
        TMPDIR: tmpdir(),
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, '.config'),
        VESPIARY_HOME: home,
        VESPIARY_SOCKET: socket.path,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        NO_COLOR: '1',
      };
      const initFile = join(dir, 'init.json');
      await writeFile(
        initFile,
        JSON.stringify({
          listen: { host: '127.0.0.1', port },
          logLevel: 'warn',
          seed: {
            settings: {
              orchestrator: { enabled: false },
              swarm: {
                provider: 'claude',
                maxConcurrentJobs: 1,
                memory: {
                  reserveForHost: '0%',
                  pressureAvg10: 100,
                  loadPerCpu: 100,
                },
                review: { enabled: false },
              },
              executor: {
                launcher: 'detached',
                limits: { memoryMax: '64M' },
                gitUser: { name: 'Vespiary E2E' },
              },
              providers: {
                claude: {
                  command: FAKE_AGENT,
                  env: { FAKE_AGENT_LINES_FILE: linesFile },
                },
                codex: { command: '/nonexistent/codex' },
                opencode: { command: '/nonexistent/opencode' },
                grok: { command: '/nonexistent/grok', via: 'cli' },
              },
            },
          },
        })
      );
      const report = await vespiary([
        'init',
        '--non-interactive',
        '--config',
        initFile,
        '--project',
        `demo=${repo}`,
        '--owner',
        'Alice',
        '--service',
        'none',
      ]);
      assert.equal(report.home, home);
      assert.deepEqual(report.seeded.projects, ['demo']);
      await startDaemon();
    });

    after(async () => {
      try {
        await stopDaemon('SIGTERM');
      } finally {
        await resources.disposeAsync();
      }
    });

    it('answers health checks over TCP and status over the unix socket', async () => {
      const health = await fetch(`${url}/healthz`);
      assert.equal(health.status, 200);
      const status = await vespiary(['status']);
      assert.equal(status.node.leader, true);
      assert.equal(typeof status.node.leaderEpoch, 'number');
    });

    it('runs a queued job to success', async () => {
      const job = await vespiary(
        ['queue', 'add', '--project', 'demo', '--title', 'First', '-'],
        {
          stdin: 'Add a file.\n',
        }
      );
      const done = await waitForJob(job.id, ['succeeded', 'failed', 'parked']);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      assert.equal(done.resultSummary, 'Done: all good.');
    });

    it('reports a local branch and pushes the saved commit through the CLI', async () => {
      await vespiary([
        'projects',
        'add',
        'local',
        '--git',
        `file://${join(dir, 'repo')}`,
        '--no-push',
        '--setup',
        'echo change > change.txt',
      ]);
      const job = await vespiary(
        ['queue', 'add', '--project', 'local', '--title', 'Save locally', '-'],
        { stdin: 'Add a file.\n' }
      );
      const done = await waitForJob(job.id, ['succeeded', 'failed', 'parked']);
      assert.equal(done.pushSkipped, 'project-disabled');
      assert.equal(done.pushError, null);
      const sent = await vespiary(['jobs', 'push', job.id]);
      assert.equal(sent.metadata.commit, done.metadata.commit);
      const shown = await vespiary(['jobs', 'show', job.id]);
      assert.equal(shown.metadata.pushed, true);
      assert.equal(shown.pushSkipped, null);
    });

    it('picks a running job up again after the daemon is killed', async () => {
      await vespiary([
        'config',
        'set',
        '--string',
        'providers.claude.env.FAKE_AGENT_SLEEP_MS',
        '4000',
      ]);
      const job = await vespiary(
        ['queue', 'add', '--project', 'demo', '--title', 'Slow', '-'],
        { stdin: 'Slowly.\n' }
      );
      await waitForJob(job.id, ['running']);
      await stopDaemon('SIGKILL');
      await startDaemon();
      const done = await waitForJob(
        job.id,
        ['succeeded', 'failed', 'parked'],
        60_000
      );
      assert.equal(done.state, 'succeeded', done.error ?? '');
      assert.equal(
        done.attempts,
        0,
        'reattached to the agent that kept running, not retried'
      );
      await vespiary([
        'config',
        'unset',
        'providers.claude.env.FAKE_AGENT_SLEEP_MS',
      ]);
    });

    it('reorders, reprioritises and clears the queue', async () => {
      const status = await vespiary(['status']);
      const nodeId = status.node.id;
      await vespiary(['nodes', 'drain', nodeId]);
      /** @type {string[]} */
      const ids = [];
      for (const title of ['one', 'two', 'three']) {
        const job = await vespiary(
          ['queue', 'add', '--project', 'demo', '--title', title, '-'],
          { stdin: `${title}\n` }
        );
        ids.push(job.id);
      }
      await vespiary(['queue', 'move', /** @type {string} */ (ids[2]), 'top']);
      let queue = await vespiary(['queue', 'ls']);
      assert.equal(queue.jobs[0].id, ids[2]);
      await vespiary(['queue', 'prio', /** @type {string} */ (ids[1]), '50']);
      queue = await vespiary(['queue', 'ls']);
      assert.equal(queue.jobs[0].id, ids[1]);
      await vespiary(['queue', 'clear', '--yes']);
      queue = await vespiary(['queue', 'ls']);
      assert.deepEqual(queue.jobs, []);
      await vespiary(['nodes', 'undrain', nodeId]);
    });

    it('serves MCP tools to the token of an MCP client', async () => {
      const token = await vespiary([
        'tokens',
        'create',
        '--for',
        'Alice',
        '--allow',
        'queue',
        '--label',
        'e2e',
      ]);
      const client = new Client({ name: 'vespiary-e2e', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(
        new URL(`${url}/mcp`),
        {
          requestInit: { headers: { authorization: `Bearer ${token.token}` } },
        }
      );
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        assert.ok(tools.some(tool => tool.name === 'queue_enqueue'));
      } finally {
        await client.close();
      }
    });

    it('serves the dashboard with a strict CSP and checks a setup code', async () => {
      const page = await fetch(`${url}/`);
      assert.equal(page.status, 200);
      const csp = page.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/);
      assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
      const stateResponse = await fetch(`${url}/api/v1/auth/state`);
      const state = await stateResponse.json();
      assert.equal(state.setup.completed, false);
      const setup = await vespiary(['setup-code']);
      const check = await fetch(`${url}/api/v1/auth/setup/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: url },
        body: JSON.stringify({ code: setup.code }),
      });
      const checkText = await check.clone().text();
      assert.equal(check.status, 200, checkText);
      const checked = await check.json();
      assert.equal(checked.ok, true);
      const laterResponse = await fetch(`${url}/api/v1/auth/state`);
      const later = await laterResponse.json();
      assert.equal(later.setup.codeActive, true);
    });
  }
);
