import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadBootstrapConfig } from "../../src/config/bootstrap.js";
import { createLogger } from "../../src/core/logger.js";
import { createSecrets } from "../../src/core/secrets.js";
import { createExecutor } from "../../src/executor/executor.js";
import { createTestServices, TEST_KEY } from "../helpers/services.js";
import { waitUntil } from "../helpers/wait.js";

export const FAKE_AGENT = new URL("./agent.js", import.meta.url).pathname;
const WRAPPER_ENTRY = new URL("./wrapper-entry.js", import.meta.url).pathname;

const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

/**
 * @param {string} cwd
 * @param {string[]} args
 */
export const git = (cwd, args) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();

/** A source repository with one commit on main. */
export async function createSourceRepo() {
  const dir = await mkdtemp(join(tmpdir(), "vespiary-src-"));
  git(dir, ["init", "--quiet", "-b", "main"]);
  await writeFile(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "--quiet", "-m", "init"]);
  return dir;
}

/**
 * Claude stream-json lines the fake agent prints instead of its own format.
 * @param {string} result
 */
export function claudeStream(result) {
  return [
    { type: "system", subtype: "init", session_id: "sess-1", model: "claude-sonnet-5" },
    {
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "Working." }],
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result,
      session_id: "sess-1",
      total_cost_usd: 0.25,
      modelUsage: {
        "claude-sonnet-5": { inputTokens: 1500, outputTokens: 300, cacheReadInputTokens: 40, costUSD: 0.25 },
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
}

/**
 * Services, a module context and an executor that launches `test/executor/wrapper-entry.js` detached, with the fake
 * agent configured as the claude command.
 * @param {{ agentEnv?: Record<string, string>, maxConcurrentJobs?: number }} [options]
 */
export async function createExecutorHarness(options = {}) {
  const test = await createTestServices({ queue: { backoffMs: () => 0 } });
  const { services, paths } = test;
  const config = await loadBootstrapConfig({ env: { VESPIARY_HOME: paths.home, VESPIARY_LISTEN_PORT: "0" } });
  const linesFile = join(paths.home, "agent-lines.jsonl");
  await writeFile(linesFile, `${claudeStream("Done: all good.")}\n`);
  await services.settings.update("providers", {
    claude: { command: FAKE_AGENT, env: { FAKE_AGENT_LINES_FILE: linesFile, ...options.agentEnv } },
  });
  await services.settings.update("executor", { launcher: "detached", gitUser: { name: "Vespiary Test" } });
  await services.settings.update("swarm", { maxConcurrentJobs: options.maxConcurrentJobs ?? 2 });
  /** @type {string[]} */
  const cleanups = [];
  const ctx = {
    config,
    services,
    events: test.events,
    log: createLogger({ level: "silent" }),
    paths,
    nodeId: test.nodeId,
    isLeader: () => true,
    leaderEpoch: () => 1,
    verifyLeader: async () => true,
    url: () => null,
    secrets: createSecrets(TEST_KEY),
    clock: test.clock,
  };
  /** @param {Partial<import('../../src/executor/executor.js').ExecutorOptions>} [overrides] */
  const executor = (overrides = {}) =>
    createExecutor(ctx, {
      pollMs: 50,
      heartbeatMs: 200,
      monitorMs: 50,
      cancelGraceMs: 500,
      apiUrl: "http://127.0.0.1:9",
      wrapperArgv: (jobId, home) => [process.execPath, WRAPPER_ENTRY, jobId, home],
      // Keeps the developer's git config (signing, hooks) out of the commits the executor makes.
      env: { ...process.env, HOME: paths.home, XDG_CONFIG_HOME: join(paths.home, ".config") },
      ...overrides,
    });
  return {
    ...test,
    ctx,
    executor,
    linesFile,
    /** @param {Record<string, string>} env */
    async agentEnv(env) {
      await services.settings.update("providers", {
        claude: { env: { FAKE_AGENT_LINES_FILE: linesFile, ...env } },
      });
    },
    /** @param {string} dir */
    track(dir) {
      cleanups.push(dir);
    },
    async cleanup() {
      for (const dir of cleanups) await rm(dir, { recursive: true, force: true });
      await test.cleanup();
    },
  };
}

/**
 * @param {import('../../src/services/index.js').Services} services
 * @param {string} id
 * @param {string[]} states
 */
export async function waitForState(services, id, states) {
  /** @type {string | undefined} */
  let last;
  try {
    await waitUntil(
      async () => {
        const job = await services.jobs.get(id);
        last = job.state;
        return states.includes(job.state);
      },
      { what: `job ${id} to reach ${states.join("/")}` },
    );
  } catch (error) {
    throw new Error(`${/** @type {Error} */ (error).message} (last state ${last})`, { cause: error });
  }
  return services.jobs.get(id);
}

/** @param {number} pid */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
