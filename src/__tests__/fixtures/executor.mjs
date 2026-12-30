import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { shellQuote } from '#core/shell.mjs';
import { createExecutor } from '#executor/executor.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { mockHookHost } from '#test/hook-host.mjs';

import { reviewSandboxProblem } from './bubblewrap.mjs';
import { GIT_IDENTITY, ISOLATED_GIT_ENV, TEST_KEY } from './constants.mjs';
import { namespaceIds, readProc } from './proc.mjs';
import { createTestServices } from './services.mjs';
import { waitUntil } from './wait.mjs';

mockHookHost();

/** @import { JobGroups } from '#executor/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ExecutorHarness,
 *   ExecutorHarnessOptions,
 *   TestServices,
 * } from '#test/types.d.ts'
 */

/**
 * The fake agent as the executor runs it: it answers provider detection without
 * the job's sleep.
 */
export const FAKE_AGENT = join(import.meta.dirname, 'executor-agent.mjs');

/** The PATH of the executor, where asking the fake agent for its version costs
 * no start of Node.js. */
const QUICK_PATH = `${join(import.meta.dirname, 'quick-node')}:${process.env.PATH}`;

/**
 * Exercise the real review export on hosts without user namespaces. Only
 * accept the probe, Git, the fixture setup and the fake agent.
 *
 * @param {string} home - Disposable fixture home
 * @param {string} [setup] - Exact setup command for the test project
 * @returns {Promise<string>}
 */
export async function fakeReviewPath(home, setup = '') {
  const bin = join(home, 'review-bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'bwrap'),
    `#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
case "$1" in
  true|git) ;;
  /bin/sh)
    # Below the shell that waits for it as the first process.
    test "$#" = 7
    test "$6" = -c
    test "$7" = ${shellQuote(setup)} ;;
  */node)
    test "$3" = --version || test "$3" = ${shellQuote(FAKE_AGENT)}
    test "$PWD" = "$TMPDIR/export" ;;
  *) exit 1 ;;
esac
exec "$@"
`,
    { mode: 0o700 }
  );
  return `${bin}:${process.env.PATH}`;
}

/**
 * For tests of what a review is shown rather than of its confinement: the real
 * sandbox where it works, else the stand-in of `fakeReviewPath`.
 *
 * @param {string} home - Disposable fixture home
 * @param {string} [setup] - Exact setup command for the test project
 * @returns {Promise<{ env?: NodeJS.ProcessEnv }>} Options for the executor
 */
export async function reviewOptions(home, setup) {
  const problem = await reviewSandboxProblem();
  if (!problem) {
    return {};
  }
  assert.notEqual(process.env.VESPIARY_REQUIRE_REVIEW_SANDBOX, '1', problem);
  const path = await fakeReviewPath(home, setup);
  return { env: { ...process.env, HOME: home, PATH: path } };
}

const WRAPPER_ENTRY = join(import.meta.dirname, 'wrapper-entry.mjs');

const GIT_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
  ),
  ...ISOLATED_GIT_ENV,
};

/**
 * Git's upkeep runs on after its command and prunes what a test makes by hand,
 * such as an empty `worktrees/<name>`.
 */
const NO_UPKEEP = ['-c', 'maintenance.auto=false'];

/**
 * Runs git with a fixed identity and none of the developer's configuration.
 *
 * @param {string} cwd - Working directory
 * @param {string[]} args - Git arguments
 * @param {Record<string, string>} [env] - More variables, such as a fixed date
 * @returns {string} Trimmed standard output
 */
export const git = (cwd, args, env) =>
  execFileSync('git', [...NO_UPKEEP, ...GIT_IDENTITY, ...args], {
    cwd,
    env: { ...GIT_ENV, ...env },
    encoding: 'utf8',
  }).trim();

/**
 * Creates a source repository with one commit on main, in a temp directory the
 * caller removes.
 *
 * @returns {Promise<string>} The repository path
 */
export const createSourceRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vespiary-src-'));
  git(dir, ['init', '--quiet', '-b', 'main']);
  await writeFile(join(dir, 'README.md'), '# demo\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '--quiet', '-m', 'init']);
  return dir;
};

/**
 * Builds the Claude stream-json lines the fake agent prints instead of its own
 * format.
 *
 * @param {string} result - Text of the final result event
 * @returns {string} Newline-separated JSON lines
 */
export const claudeStream = result =>
  [
    {
      type: 'system',
      subtype: 'init',
      session_id: 'sess-1',
      model: 'claude-sonnet-5',
    },
    {
      type: 'assistant',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5',
        content: [{ type: 'text', text: 'Working.' }],
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result,
      session_id: 'sess-1',
      total_cost_usd: 0.25,
      modelUsage: {
        'claude-sonnet-5': {
          inputTokens: 1500,
          outputTokens: 300,
          cacheReadInputTokens: 40,
          costUSD: 0.25,
        },
      },
    },
  ]
    .map(line => JSON.stringify(line))
    .join('\n');

/**
 * Builds the module context an executor runs in, as the leader of a one-node
 * cluster.
 *
 * @param {TestServices} test - The services harness
 * @returns {Promise<ModuleContext>} The context
 */
const createExecutorContext = async test => {
  const loaded = await loadBootstrapConfig({
    env: { VESPIARY_HOME: test.paths.home, VESPIARY_LISTEN_PORT: '0' },
  });
  // The store the services use, as a daemon's config names its own: what the
  // executor does to the home must find the real database there.
  const config = test.storePath
    ? {
        ...loaded,
        store: { driver: /** @type {const} */ ('sqlite'), url: test.storePath },
      }
    : loaded;

  return {
    config,
    services: test.services,
    events: test.events,
    log: createLogger({ level: 'silent' }),
    paths: test.paths,
    nodeId: test.nodeId,
    isLeader: () => true,
    leaderEpoch: () => 1,
    verifyLeader: async () => true,
    url: () => null,
    secrets: createSecrets(TEST_KEY),
    clock: test.clock,
  };
};

/**
 * Configures the fake agent as the claude command, the detached launcher and
 * the swarm size.
 *
 * @param {Services} services - The services to configure
 * @param {{ linesFile: string, options: ExecutorHarnessOptions }} setup - The
 * agent's lines file and the caller's options
 * @returns {Promise<void>}
 */
const configureSwarm = async (services, { linesFile, options }) => {
  await services.settings.update('providers', {
    claude: {
      command: FAKE_AGENT,
      env: { FAKE_AGENT_LINES_FILE: linesFile, ...options.agentEnv },
    },
  });
  await services.settings.update('executor', {
    launcher: 'detached',
    gitUser: { name: 'Vespiary Test' },
    limits: { memoryMax: '64M' },
  });
  await services.settings.update('swarm', {
    maxConcurrentJobs: options.maxConcurrentJobs ?? 2,
  });
};

/**
 * Stands in for the kernel's control groups, which tests cannot make on every
 * host: a job's group holds the wrapper the fake launcher started, and what
 * `left` names.
 *
 * @param {(wrapper: number) => number[] | Promise<number[]>} [left] - Pids of
 * other processes in the group of that wrapper, for a test that leaves some
 * @returns {JobGroups} What the executor asks
 */
export const fakeJobGroups = (left = () => []) => ({
  groupOf: async pid =>
    `/sys/fs/cgroup/made-up.slice/vespiary-agent@${pid}.service`,
  groupRuns: async group => {
    const wrapper = Number(/@(\d+)\./.exec(group)?.[1]);
    const others = await left(wrapper);

    return [wrapper, ...others].some(isAlive);
  },
  unexpectedManager: async () => false,
});

/**
 * Kills what a test's jobs still run: their wrappers are detached, so a job
 * that a test leaves asleep outlives it, and writes its coverage while CI
 * packs it. Every process of such a job carries the fake agent's lines file.
 *
 * @param {string} linesFile - The harness's own file
 * @returns {Promise<void>}
 */
const endJobs = async linesFile => {
  // The proc mount can list host PIDs even though kill takes local PIDs.
  const level = namespaceIds(readProc('self/status'), 'NSpid').length - 1;
  const mine = `FAKE_AGENT_LINES_FILE=${linesFile}`;
  const names = await readdir('/proc').catch(() => []);
  const pids = names.filter(name => /^\d+$/.test(name)).map(Number);
  await Promise.all(
    pids.map(async pid => {
      const env = await readFile(`/proc/${pid}/environ`, 'utf8').catch(
        () => ''
      );
      if (!env.split('\0').includes(mine)) {
        return;
      }
      const local = namespaceIds(readProc(`${pid}/status`), 'NSpid')[level];
      if (local > 1 && local !== process.pid) {
        try {
          process.kill(local, 'SIGKILL');
        } catch {
          // It ended meanwhile.
        }
      }
    })
  );
};

/**
 * Creates services, a module context and an executor factory that launches
 * `wrapper-entry.mjs` detached, with the fake agent configured as the claude
 * command.
 *
 * @param {ExecutorHarnessOptions} [options] - Extra agent environment and the
 * swarm size
 * @returns {Promise<ExecutorHarness>} The harness, disposable with
 * `await using`
 */
export const createExecutorHarness = async (options = {}) => {
  const test = await createTestServices({ queue: { backoffMs: () => 0 } });
  const { services, paths } = test;
  // Git wrappers can create the hook directory before the gate installs links.
  const bin = join(paths.home, 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await chmod(bin, 0o700);
  if (options.isolated) {
    const { useTestJail } = await import('./git-jail.mjs');
    await useTestJail(paths);
  }
  const ctx = await createExecutorContext(test);
  const linesFile = join(paths.home, 'agent-lines.jsonl');
  await writeFile(linesFile, `${claudeStream('Done: all good.')}\n`);
  await configureSwarm(services, { linesFile, options });
  /** @type {string[]} */
  const tracked = [];

  /**
   * Deletes the tracked directories, then the services harness.
   *
   * @returns {Promise<void>}
   */
  const cleanup = async () => {
    dropJail(paths);
    await endJobs(linesFile);
    for (const dir of tracked) {
      await rm(dir, { recursive: true, force: true });
    }

    await test.cleanup();
  };

  return {
    ...test,
    ctx,
    executor: (overrides = {}) =>
      createExecutor(ctx, {
        // The host agent slice includes unrelated jobs on a shared runner.
        sampleSlice: async () => [null, null, null],
        // Isolated jobs would otherwise configure and sample the real agent slice.
        getSlice: async () => null,
        jobGroups: fakeJobGroups(),
        protectsWrappers: async () => true,
        sampleCapacityHost: () =>
          Promise.resolve({
            memory: { total: 32 * 2 ** 30, available: 24 * 2 ** 30 },
            psi: 0,
            cpus: 8,
            load: 0,
          }),
        pollMs: 50,
        heartbeatMs: 200,
        monitorMs: 50,
        cancelGraceMs: 500,
        endGraceMs: 2000,
        apiUrl: 'http://127.0.0.1:9',
        wrapperArgv: (jobId, home) => [
          process.execPath,
          WRAPPER_ENTRY,
          jobId,
          home,
        ],
        // Keeps the developer's git config (signing, hooks) out of the commits
        // the executor makes.
        env: {
          ...process.env,
          PATH: QUICK_PATH,
          HOME: paths.home,
          XDG_CONFIG_HOME: join(paths.home, '.config'),
        },
        ...overrides,
      }),
    linesFile,
    async agentEnv(env) {
      await services.settings.update('providers', {
        claude: { env: { FAKE_AGENT_LINES_FILE: linesFile, ...env } },
      });
    },
    track(dir) {
      tracked.push(dir);
    },
    cleanup,
    [Symbol.asyncDispose]: cleanup,
  };
};

/**
 * Waits until a job reaches one of `states`, naming its last state if it never
 * does.
 *
 * @param {Services} services - The services to read the job from
 * @param {string} id - Job id
 * @param {string[]} states - Accepted states
 * @param {number} [timeoutMs] - Maximum wait for a state change
 * @returns {ReturnType<Services['jobs']['get']>} The job in its accepted state
 */
export const waitForState = async (services, id, states, timeoutMs) => {
  /** @type {string | undefined} */
  let last;

  try {
    await waitUntil(
      async () => {
        const job = await services.jobs.get(id);
        last = job.state;
        return states.includes(job.state);
      },
      { timeoutMs, what: `job ${id} to reach ${states.join('/')}` }
    );
  } catch (error) {
    throw new Error(
      `${/** @type {Error} */ (error).message} (last state ${last})`,
      { cause: error }
    );
  }

  return services.jobs.get(id);
};

/**
 * Checks whether a process exists, by sending it signal 0.
 *
 * @param {number} pid - Process id
 * @returns {boolean} True while the process is alive (or a zombie)
 */
export const isAlive = pid => {
  // 0 is this process's own group, which always answers.
  assert.ok(pid > 0, `no process id: ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** @import {TestContext} from 'node:test' */

/**
 * Stop each worker before removing the services and files it uses.
 * @param {TestContext} t - Test owning the workers
 * @param {ExecutorHarness} h - Shared harness
 * @param {...ReturnType<ExecutorHarness['executor']>} executors - In stop order
 */
export const cleanupExecutors = (t, h, ...executors) => {
  t.after(async () => {
    for (const executor of executors) {
      await executor.stop();
    }

    await h.cleanup();
  });
};

/**
 * A terminal queue state can precede removal of the executor's state file.
 * @param {string} path - State file
 * @param {Parameters<typeof waitUntil>[1]} options - Timeout and diagnostic
 * @returns {Promise<void>}
 */
export const waitForStateRemoval = (path, options) =>
  waitUntil(async () => {
    const left = await pathExists(path);
    return !left;
  }, options);

/**
 * @param {string} path - A file or folder
 * @returns {Promise<string>} Its mode
 */
export const modeOf = async path => {
  const info = await stat(path);
  return (info.mode & 0o7777).toString(8);
};
