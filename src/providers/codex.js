import { runCommand } from "../core/process.js";
import { COMMON_BUSY, capabilities, count, detectVersion, parseJsonLine, tomlString, usageEntry } from "./shared.js";

/** @import { BuildOptions, Invocation, ProviderAdapter, ProviderEvent } from './types.js' */

/**
 * OpenAI Codex CLI flags, checked against codex-rs/exec/src/cli.rs, codex-rs/utils/cli/src/shared_options.rs and
 * https://learn.chatgpt.com/docs/developer-commands (2026-12). `--json`, `-o`, `--skip-git-repo-check` and `-m` are
 * global on `exec`, so they also apply to `exec resume`.
 */
export const CODEX_FLAGS = Object.freeze({
  exec: "exec",
  resume: "resume",
  resumeLast: "--last",
  json: "--json",
  sandbox: "--sandbox",
  cd: "-C",
  outputLastMessage: "-o",
  skipGitRepoCheck: "--skip-git-repo-check",
  model: "-m",
  config: "-c",
  addDir: "--add-dir",
  askForApproval: "--ask-for-approval",
  stdinPrompt: "-",
});

/** Config keys passed with `-c key=value` (values are TOML). */
export const CODEX_CONFIG_KEYS = Object.freeze({
  networkAccess: "sandbox_workspace_write.network_access",
  mcpUrl: "mcp_servers.vespiary.url",
  mcpBearerEnv: "mcp_servers.vespiary.bearer_token_env_var",
});

export const CODEX_TOKEN_ENV = "VESPIARY_TOKEN";

const CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  sandbox: true,
  mcp: true,
});

/**
 * @param {string} authKind
 * @param {string | null} secret
 * @param {string | null} home
 * @returns {Record<string, string>}
 */
function credentialEnvFor(authKind, secret, home) {
  /** @type {Record<string, string>} */
  const env = home ? { CODEX_HOME: home } : {};
  // CODEX_API_KEY is the documented per-run key for `codex exec`; the TUI needs `codex login --with-api-key` instead.
  if (authKind === "api_key" && secret) env.CODEX_API_KEY = secret;
  return env;
}

/**
 * @param {BuildOptions} opts
 * @returns {{ args: string[], env: Record<string, string> }}
 */
function commonFlags(opts) {
  const sandbox = opts.mode === "ro" ? "read-only" : opts.settings.sandbox;
  const args = [CODEX_FLAGS.sandbox, sandbox, CODEX_FLAGS.cd, opts.cwd];
  if (sandbox === "workspace-write") {
    args.push(
      CODEX_FLAGS.config,
      `${CODEX_CONFIG_KEYS.networkAccess}=${opts.settings.networkAccess ? "true" : "false"}`,
    );
    for (const dir of opts.writableRoots ?? []) args.push(CODEX_FLAGS.addDir, dir);
  }
  if (opts.model) args.push(CODEX_FLAGS.model, opts.model);
  /** @type {Record<string, string>} */
  const env = {
    ...opts.settings.env,
    ...(opts.account ? credentialEnvFor(opts.account.authKind, opts.account.secret, opts.account.home) : {}),
  };
  if (opts.mcp) {
    args.push(
      CODEX_FLAGS.config,
      `${CODEX_CONFIG_KEYS.mcpUrl}=${tomlString(opts.mcp.url)}`,
      CODEX_FLAGS.config,
      `${CODEX_CONFIG_KEYS.mcpBearerEnv}=${tomlString(CODEX_TOKEN_ENV)}`,
    );
    env[CODEX_TOKEN_ENV] = opts.mcp.token;
  }
  return { args, env };
}

/**
 * `codex exec --json` events (codex-rs/exec/src/exec_events.rs). `input_tokens` includes the cached part, so the
 * uncached input is the difference; `reasoning_output_tokens` is part of `output_tokens`. Error items (warnings,
 * deprecations, model reroutes) and top-level `error` events (stream retries) arrive while the turn keeps running;
 * only `turn.failed` ends it.
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
export function parseCodexLine(line) {
  const event = parseJsonLine(line);
  if (!event) return null;
  switch (event.type) {
    case "thread.started":
      return { type: "session", sessionId: event.thread_id };
    case "turn.completed": {
      const usage = event.usage ?? {};
      const cached = count(usage.cached_input_tokens);
      return {
        type: "usage",
        usage: {
          scope: "partial",
          entries: [
            usageEntry({
              inputTokens: Math.max(0, count(usage.input_tokens) - cached),
              outputTokens: usage.output_tokens,
              cacheReadTokens: cached,
              cacheWriteTokens: usage.cache_write_input_tokens,
              reasoningTokens: usage.reasoning_output_tokens,
            }),
          ],
        },
      };
    }
    case "turn.failed":
      return { type: "error", message: String(event.error?.message ?? "turn failed") };
    case "error":
      return { type: "notice", message: String(event.message ?? "error") };
    case "item.completed": {
      const item = event.item ?? {};
      switch (item.type) {
        case "agent_message":
          return { type: "text", text: String(item.text ?? "") };
        case "command_execution":
          return { type: "tool", name: "shell", input: { command: item.command, exitCode: item.exit_code } };
        case "file_change":
          return { type: "tool", name: "apply_patch", input: { changes: item.changes } };
        case "mcp_tool_call":
          return { type: "tool", name: `${item.server}.${item.tool}`, input: item.arguments };
        case "web_search":
          return { type: "tool", name: "web_search", input: { query: item.query } };
        case "error":
          return { type: "notice", message: String(item.message ?? "error") };
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/** @returns {ProviderAdapter} */
export function createCodexAdapter() {
  return {
    id: "codex",
    label: "OpenAI Codex",
    capabilities: CAPABILITIES,
    capabilitiesFor: () => CAPABILITIES,
    checkRole: () => null,
    credentialEnv: ["CODEX_API_KEY", "OPENAI_API_KEY", "CODEX_HOME"],
    credentialEnvFor,
    instructionsFile: "AGENTS.md",
    loginFiles: ["auth.json"],
    login: { args: ["login"], note: "without a browser on this machine, add --device-auth" },

    async detect(opts) {
      const command = opts.command ?? opts.settings?.command ?? "codex";
      const found = await detectVersion(command, opts.env);
      if (!found.installed) return found;
      const status = await runCommand(command, ["login", "status"], { env: opts.env, timeoutMs: 15_000 });
      return { ...found, authenticated: status.code === 0 };
    },

    /** @returns {Invocation} */
    buildExec(opts) {
      const common = commonFlags(opts);
      const args = [CODEX_FLAGS.exec, CODEX_FLAGS.json, CODEX_FLAGS.skipGitRepoCheck, ...common.args];
      if (opts.resultFile) args.push(CODEX_FLAGS.outputLastMessage, opts.resultFile);
      args.push(...opts.settings.extraArgs, CODEX_FLAGS.stdinPrompt);
      return { command: opts.settings.command, args, env: common.env, stdin: "prompt", files: [], parser: "codex" };
    },

    buildInteractive(opts) {
      if (opts.account?.authKind === "api_key") {
        throw new TypeError(
          "Codex's TUI does not read CODEX_API_KEY, so an API-key account cannot run it in tmux: use " +
            "orchestrator.mode headless, or a Codex account added with --cli-login",
        );
      }
      const common = commonFlags(opts);
      const args = [
        ...(opts.resume ? [CODEX_FLAGS.resume, CODEX_FLAGS.resumeLast] : []),
        ...common.args,
        CODEX_FLAGS.askForApproval,
        "on-request",
        ...opts.settings.extraArgs,
      ];
      if (opts.initialPrompt) args.push(opts.initialPrompt);
      return { command: opts.settings.command, args, env: common.env, stdin: "ignore", files: [], parser: "codex" };
    },

    buildHeadlessTurn(opts) {
      const common = commonFlags(opts);
      const args = [CODEX_FLAGS.exec, CODEX_FLAGS.json, CODEX_FLAGS.skipGitRepoCheck, ...common.args];
      if (opts.resultFile) args.push(CODEX_FLAGS.outputLastMessage, opts.resultFile);
      args.push(...opts.settings.extraArgs);
      if (opts.sessionId) args.push(CODEX_FLAGS.resume, opts.sessionId);
      args.push(CODEX_FLAGS.stdinPrompt);
      return { command: opts.settings.command, args, env: common.env, stdin: "prompt", files: [], parser: "codex" };
    },

    parseOutputLine: parseCodexLine,

    paneHints: {
      busy: [...COMMON_BUSY, /\bWorking \(\d+/],
      ready: [/\d+% context left/i, /^\s*›\s*$/m],
      dialog: [
        /Would you like to (run|make|grant|send input)/,
        /Do you want to approve network access/,
        /No, and tell Codex what to do differently/,
        /No, continue without (running it|permissions)/,
      ],
    },
  };
}
