import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { claudeStream, FAKE_AGENT } from "../executor/setup.js";
import { waitUntil } from "../helpers/wait.js";

/*
 * The installed product end to end, as separate processes: `vespiary init`, `vespiary daemon`, and the CLI over the
 * daemon's unix socket. The swarm runs the fake agent as Claude Code, detached (never through the user's systemd),
 * with the orchestrator off; every other provider points at a path that does not exist.
 */

const BIN = new URL("../../bin/vespiary.js", import.meta.url).pathname;
const execFileAsync = promisify(execFile);

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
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
/** @type {import('node:child_process').ChildProcess | null} */
let daemon = null;
let daemonLog = "";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  await new Promise((resolve) => {
    server.close(() => resolve(undefined));
  });
  return address.port;
}

/**
 * @param {string[]} args
 * @param {{ stdin?: string }} [options]
 * @returns {Promise<any>}
 */
async function vespiary(args, options = {}) {
  const child = execFileAsync(process.execPath, [BIN, ...args, "--json"], { env, cwd: dir, timeout: 30_000 });
  if (options.stdin !== undefined) child.child.stdin?.end(options.stdin);
  else child.child.stdin?.end();
  try {
    const { stdout } = await child;
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (error) {
    const failed = /** @type {{ stdout?: string, stderr?: string }} */ (error);
    assert.fail(`vespiary ${args.join(" ")} failed\n${failed.stderr ?? ""}${failed.stdout ?? ""}\n${daemonLog}`);
  }
}

/**
 * @param {() => Promise<boolean>} predicate
 * @param {string} what
 * @param {number} [timeoutMs]
 */
async function waitForDaemon(predicate, what, timeoutMs = 30_000) {
  try {
    await waitUntil(() => predicate().catch(() => false), { what, timeoutMs, intervalMs: 100 });
  } catch (error) {
    assert.fail(`${/** @type {Error} */ (error).message}\n${daemonLog}`);
  }
}

async function startDaemon() {
  const child = spawn(process.execPath, [BIN, "daemon"], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk) => {
    daemonLog += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    daemonLog += String(chunk);
  });
  daemon = child;
  await waitForDaemon(async () => {
    const response = await fetch(`${url}/readyz`);
    return response.ok;
  }, "the daemon to answer /readyz");
  return child;
}

/** @param {NodeJS.Signals} signal */
async function stopDaemon(signal) {
  const child = daemon;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
  });
  child.kill(signal);
  await exited;
  daemon = null;
}

/**
 * @param {string} id
 * @param {string[]} states
 * @param {number} [timeoutMs]
 */
async function waitForJob(id, states, timeoutMs) {
  /** @type {any} */
  let job = null;
  await waitForDaemon(
    async () => {
      job = await vespiary(["jobs", "show", id]);
      return states.includes(job.state);
    },
    `job ${id} to reach ${states.join(" or ")}`,
    timeoutMs,
  );
  return job;
}

describe("vespiary end to end", { skip: hasGit ? false : "git is not installed", timeout: 180_000 }, () => {
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "vsp-e2e-"));
    home = join(dir, "h");
    const repo = join(dir, "repo");
    const gitEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    execFileSync("git", ["init", "--quiet", "-b", "main", repo], { env: gitEnv });
    await writeFile(join(repo, "README.md"), "# demo\n");
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    execFileSync("git", [...identity, "-C", repo, "add", "README.md"], { env: gitEnv });
    execFileSync("git", [...identity, "-C", repo, "commit", "--quiet", "-m", "init"], { env: gitEnv });

    const linesFile = join(dir, "agent-lines.jsonl");
    await writeFile(linesFile, `${claudeStream("Done: all good.")}\n`);
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    // Nothing from the developer's environment: no VESPIARY_* variables, no git or agent configuration.
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, ".config"),
      VESPIARY_HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      NO_COLOR: "1",
    };
    const initFile = join(dir, "init.json");
    await writeFile(
      initFile,
      JSON.stringify({
        listen: { host: "127.0.0.1", port },
        logLevel: "warn",
        seed: {
          settings: {
            orchestrator: { enabled: false },
            swarm: { provider: "claude", maxConcurrentJobs: 1 },
            executor: { launcher: "detached", gitUser: { name: "Vespiary E2E" } },
            providers: {
              claude: { command: FAKE_AGENT, env: { FAKE_AGENT_LINES_FILE: linesFile } },
              codex: { command: "/nonexistent/codex" },
              opencode: { command: "/nonexistent/opencode" },
              grok: { command: "/nonexistent/grok", via: "cli" },
            },
          },
        },
      }),
    );
    const report = await vespiary([
      "init",
      "--non-interactive",
      "--config",
      initFile,
      "--project",
      `demo=${repo}`,
      "--owner",
      "Ana",
      "--service",
      "none",
    ]);
    assert.equal(report.home, home);
    assert.deepEqual(report.seeded.projects, ["demo"]);
    await startDaemon();
  });

  after(async () => {
    await stopDaemon("SIGTERM");
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("answers health checks over TCP and status over the unix socket", async () => {
    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 200);
    const status = await vespiary(["status"]);
    assert.equal(status.node.leader, true);
    assert.equal(typeof status.node.leaderEpoch, "number");
  });

  it("runs a queued job to success", async () => {
    const job = await vespiary(["queue", "add", "--project", "demo", "--title", "First", "-"], {
      stdin: "Add a file.\n",
    });
    const done = await waitForJob(job.id, ["succeeded", "failed", "parked"]);
    assert.equal(done.state, "succeeded", done.error ?? "");
    assert.equal(done.resultSummary, "Done: all good.");
  });

  it("picks a running job up again after the daemon is killed", async () => {
    await vespiary(["config", "set", "--string", "providers.claude.env.FAKE_AGENT_SLEEP_MS", "4000"]);
    const job = await vespiary(["queue", "add", "--project", "demo", "--title", "Slow", "-"], { stdin: "Slowly.\n" });
    await waitForJob(job.id, ["running"]);
    await stopDaemon("SIGKILL");
    await startDaemon();
    const done = await waitForJob(job.id, ["succeeded", "failed", "parked"], 60_000);
    assert.equal(done.state, "succeeded", done.error ?? "");
    assert.equal(done.attempts, 0, "reattached to the agent that kept running, not retried");
    await vespiary(["config", "unset", "providers.claude.env.FAKE_AGENT_SLEEP_MS"]);
  });

  it("reorders, reprioritises and clears the queue", async () => {
    const status = await vespiary(["status"]);
    const nodeId = status.node.id;
    await vespiary(["nodes", "drain", nodeId]);
    /** @type {string[]} */
    const ids = [];
    for (const title of ["one", "two", "three"]) {
      const job = await vespiary(["queue", "add", "--project", "demo", "--title", title, "-"], { stdin: `${title}\n` });
      ids.push(job.id);
    }
    await vespiary(["queue", "move", /** @type {string} */ (ids[2]), "top"]);
    let queue = await vespiary(["queue", "ls"]);
    assert.equal(queue.jobs[0].id, ids[2]);
    await vespiary(["queue", "prio", /** @type {string} */ (ids[1]), "50"]);
    queue = await vespiary(["queue", "ls"]);
    assert.equal(queue.jobs[0].id, ids[1]);
    await vespiary(["queue", "clear", "--yes"]);
    queue = await vespiary(["queue", "ls"]);
    assert.deepEqual(queue.jobs, []);
    await vespiary(["nodes", "undrain", nodeId]);
  });

  it("serves MCP tools to an orchestrator token", async () => {
    const token = await vespiary(["tokens", "create", "--role", "orchestrator", "--label", "e2e"]);
    const client = new Client({ name: "vespiary-e2e", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token.token}` } },
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "queue_enqueue"));
    } finally {
      await client.close();
    }
  });

  it("serves the dashboard with a strict CSP and checks a setup code", async () => {
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    const stateResponse = await fetch(`${url}/api/v1/auth/state`);
    const state = await stateResponse.json();
    assert.equal(state.setup.completed, false);
    const setup = await vespiary(["setup-code"]);
    const check = await fetch(`${url}/api/v1/auth/setup/check`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: url },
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
});
