import { constants } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { invalid } from "../core/errors.js";
import { runCommand } from "../core/process.js";
import { versionOf, which } from "./system.js";

/**
 * Official distribution of each agent CLI (checked against the vendors' install docs and the npm registry
 * publishers, December 2026). npm is the default everywhere because it needs no shell pipe and works the same on
 * every target; `native` runs the vendor's install script (downloaded to a file, then run with bash).
 */
export const AGENTS = Object.freeze({
  claude: {
    label: "Claude Code",
    binary: "claude",
    npm: "@anthropic-ai/claude-code",
    tags: ["latest", "stable"],
    native: "https://claude.ai/install.sh",
    nativeBin: ".local/bin",
    nativeVersionArgs: (/** @type {string} */ version) => [version],
    login:
      "run `claude` once and log in, or add a separate login: `vespiary accounts add claude --cli-login` (or `--oauth-token -` with a `claude setup-token` token)",
  },
  codex: {
    label: "OpenAI Codex CLI",
    binary: "codex",
    npm: "@openai/codex",
    tags: ["latest"],
    native: null,
    nativeBin: null,
    nativeVersionArgs: null,
    login:
      "`codex login`, or add a separate login: `vespiary accounts add codex --cli-login` (or `--api-key -` for an API key)",
  },
  opencode: {
    label: "OpenCode",
    binary: "opencode",
    npm: "@opencode/cli",
    tags: ["latest"],
    native: "https://opencode.ai/v2/install",
    nativeBin: ".opencode/bin",
    // The script ignores positional arguments (warns "Unknown option" and installs the latest release).
    nativeVersionArgs: (/** @type {string} */ version) => ["--version", version],
    login:
      "add a provider API key: `vespiary accounts add opencode --api-key -` and set a `provider/model` the key belongs to, such as `vespiary swarm use opencode:anthropic/claude-sonnet-4` (or connect one inside `opencode`)",
  },
  grok: {
    label: "Grok CLI (xAI)",
    binary: "grok",
    npm: "@xai-official/grok",
    tags: ["latest"],
    native: "https://x.ai/cli/unified/install.sh",
    nativeBin: ".local/bin",
    nativeVersionArgs: (/** @type {string} */ version) => [version],
    login:
      "`grok login --device-auth`, or add a separate login: `vespiary accounts add grok --cli-login` (or `--api-key -` for XAI_API_KEY)",
  },
});

/** @typedef {keyof typeof AGENTS} AgentName */
export const AGENT_NAMES = /** @type {AgentName[]} */ (Object.keys(AGENTS));

/**
 * @typedef {object} AgentRequest
 * @property {AgentName} name
 * @property {string} version   `latest` or an exact version
 */

/**
 * `claude,codex@0.177.3` → requests.
 * @param {string[]} items
 * @returns {AgentRequest[]}
 */
export function parseAgentList(items) {
  return items.map((item) => {
    const [name, version = "latest"] = item.split("@");
    if (!(/** @type {string[]} */ (AGENT_NAMES).includes(name ?? ""))) {
      throw invalid(`unknown agent ${JSON.stringify(name)} (one of ${AGENT_NAMES.join(", ")})`);
    }
    const agent = AGENTS[/** @type {AgentName} */ (name)];
    if (!agent.tags.includes(version) && !/^\d+\.\d+\.\d+[\w.-]*$/.test(version)) {
      throw invalid(`invalid version ${version} for ${name}: ${agent.tags.join(", ")} or an exact x.y.z`);
    }
    return { name: /** @type {AgentName} */ (name), version };
  });
}

/**
 * npm's global prefix when this user can write it, else `~/.local` (no sudo, ever).
 * @param {NodeJS.ProcessEnv} env
 */
export async function userNpmPrefix(env) {
  const result = await runCommand("npm", ["prefix", "--global"], { env });
  const prefix = result.code === 0 ? result.stdout.trim() : "";
  const fallback = join(env.HOME || homedir(), ".local");
  if (!prefix) return fallback;
  const canWrite = await writable(join(prefix, "lib", "node_modules"), prefix);
  return canWrite ? prefix : fallback;
}

/**
 * Whether the first existing path of the list is writable.
 * @param {...string} paths
 */
async function writable(...paths) {
  for (const path of paths) {
    try {
      await access(path, constants.W_OK);
      return true;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") return false;
    }
  }
  return false;
}

/**
 * @typedef {object} InstallStep
 * @property {AgentName} agent
 * @property {'npm' | 'native'} method
 * @property {string} command
 * @property {string[]} args
 * @property {string | null} script     native: the installer URL
 * @property {string} binDir            where the binary lands
 */

/**
 * The exact commands `install agents` would run.
 * @param {AgentRequest[]} requests
 * @param {{ method: 'npm' | 'native', prefix: string, env: NodeJS.ProcessEnv }} options
 * @returns {InstallStep[]}
 */
export function planAgentInstall(requests, options) {
  return requests.map(({ name, version }) => {
    const agent = AGENTS[name];
    if (options.method === "native") {
      if (!agent.native || !agent.nativeBin || !agent.nativeVersionArgs) {
        throw invalid(`${agent.label} has no official install script; use --method npm`);
      }
      return {
        agent: name,
        method: "native",
        command: "bash",
        args: version === "latest" ? [] : agent.nativeVersionArgs(version),
        script: agent.native,
        binDir: join(options.env.HOME || homedir(), agent.nativeBin),
      };
    }
    return {
      agent: name,
      method: "npm",
      command: "npm",
      args: ["install", "--global", "--prefix", options.prefix, "--no-fund", "--no-audit", `${agent.npm}@${version}`],
      script: null,
      binDir: join(options.prefix, "bin"),
    };
  });
}

/**
 * @typedef {object} InstallResult
 * @property {AgentName} agent
 * @property {'npm' | 'native'} method
 * @property {boolean} ok
 * @property {string | null} version   `<binary> --version` after installing
 * @property {string | null} binary
 * @property {string} [error]
 * @property {string} login            how to authenticate it next
 */

/**
 * Runs the plan and verifies each binary answers `--version`.
 * @param {InstallStep[]} steps
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (step: InstallStep) => void }} options
 * @returns {Promise<InstallResult[]>}
 */
export async function runAgentInstall(steps, options) {
  /** @type {InstallResult[]} */
  const results = [];
  for (const step of steps) {
    options.onStep?.(step);
    const env = { ...options.env, PATH: `${step.binDir}:${options.env.PATH ?? ""}` };
    let outcome;
    if (step.method === "native") {
      outcome = await runInstallerScript(/** @type {string} */ (step.script), step.args, env);
    } else outcome = await runCommand(step.command, step.args, { env, timeoutMs: 10 * 60_000 });
    const binary = await which(AGENTS[step.agent].binary, env);
    let version = null;
    if (binary) version = await versionOf(binary, env);
    const ok = outcome.code === 0 && version !== null;
    results.push({
      agent: step.agent,
      method: step.method,
      ok,
      version,
      binary,
      ...(ok
        ? {}
        : {
            error:
              (outcome.error ?? outcome.stderr.trim().split("\n").slice(-3).join(" ")) ||
              "installed binary does not run",
          }),
      login: AGENTS[step.agent].login,
    });
  }
  return results;
}

/**
 * Downloads a vendor install script to a private temp file and runs it with bash (no `curl | bash` pipe).
 * @param {string} url
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
async function runInstallerScript(url, args, env) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) return { code: -1, stdout: "", stderr: "", error: `download ${url}: ${response.status}` };
  const script = await response.text();
  if (!script.startsWith("#!")) {
    return { code: -1, stdout: "", stderr: "", error: `${url} did not return a shell script` };
  }
  const dir = await mkdtemp(join(tmpdir(), "vespiary-install-"));
  try {
    const file = join(dir, "install.sh");
    await writeFile(file, script, { mode: 0o700 });
    const result = await runCommand("bash", [file, ...args], { env, timeoutMs: 10 * 60_000 });
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
