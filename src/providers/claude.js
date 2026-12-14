import { existsSync } from "node:fs";
import { join } from "node:path";

import { runCommand } from "../core/process.js";
import { claudeGateSettings } from "../security/gate.js";
import { COMMON_BUSY, COMMON_DIALOG, capabilities, detectVersion, money, parseJsonLine, usageEntry } from "./shared.js";

/** @import { BuildOptions, FileToWrite, Invocation, ProviderAdapter, ProviderEvent } from './types.js' */

/**
 * Claude Code CLI flags, checked against https://code.claude.com/docs/en/cli-reference (2026-12). Kept in one table
 * so a rename upstream is a one-line fix.
 */
export const CLAUDE_FLAGS = Object.freeze({
  print: "-p",
  outputFormat: "--output-format",
  streamJson: "stream-json",
  verbose: "--verbose",
  permissionMode: "--permission-mode",
  mcpConfig: "--mcp-config",
  settings: "--settings",
  model: "--model",
  addDir: "--add-dir",
  resume: "--resume",
  continue: "--continue",
  readOnlyMode: "plan",
  settingSources: "--setting-sources",
  userSettingsOnly: "user",
  strictMcpConfig: "--strict-mcp-config",
  appendSystemPromptFile: "--append-system-prompt-file",
});

/** Permission rule that lets the agent call every Vespiary MCP tool; the token's role decides which ones exist. */
const CLAUDE_MCP_ALLOW_RULE = "mcp__vespiary__*";

/** Project memory files `--setting-sources user` stops loading, handed to a job explicitly instead. */
const PROJECT_MEMORY_FILES = ["CLAUDE.md", join(".claude", "CLAUDE.md")];

const CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  hooks: true,
  sandbox: true,
  mcp: true,
});

/**
 * `--mcp-config` file for the Vespiary MCP server. The token is written literally into a 0600 file of the run's own
 * directory, which is removed when the run ends.
 * @param {BuildOptions} opts
 * @param {string} name
 * @returns {FileToWrite | null}
 */
function mcpFile(opts, name) {
  if (!opts.mcp || !opts.filesDir) return null;
  const config = {
    mcpServers: {
      vespiary: { type: "http", url: opts.mcp.url, headers: { Authorization: `Bearer ${opts.mcp.token}` } },
    },
  };
  return { path: join(opts.filesDir, name), content: `${JSON.stringify(config, null, 2)}\n`, mode: 0o600 };
}

/**
 * `--settings` file: the gate as a PreToolUse hook on shell, edit and read tools, and an allow rule for the Vespiary
 * MCP tools. In `-p` runs a call that needs approval is denied, and plan, default and acceptEdits modes ask for MCP
 * calls. `disableAllHooks` is pinned because these settings override the same key from every other source.
 * @param {BuildOptions} opts
 * @param {string} name
 * @returns {FileToWrite | null}
 */
function settingsFile(opts, name) {
  const gateCommand = opts.gateCommand?.length ? opts.gateCommand : null;
  if (!opts.filesDir || (!gateCommand && !opts.mcp)) return null;
  const settings = {
    ...(gateCommand
      ? {
          ...claudeGateSettings({ argv: gateCommand, approvalTimeoutSec: opts.approvalTimeoutSec }),
          disableAllHooks: false,
        }
      : {}),
    ...(opts.mcp ? { permissions: { allow: [CLAUDE_MCP_ALLOW_RULE] } } : {}),
  };
  return { path: join(opts.filesDir, name), content: `${JSON.stringify(settings, null, 2)}\n`, mode: 0o600 };
}

/**
 * Flags that keep a job's checkout from configuring Claude Code. In `-p` mode Claude Code skips the workspace trust
 * dialog, so the worktree's `.claude/settings*.json` (hooks, env, permissions, `disableAllHooks`) and `.mcp.json`
 * servers would apply unasked; only user settings, Vespiary's `--settings` file and its `--mcp-config` load. The
 * project's CLAUDE.md is a setting source too, so it is passed back in as system prompt text.
 * @param {BuildOptions} opts
 * @returns {string[]}
 */
function jobIsolationFlags(opts) {
  /** @type {string[]} */
  const args = [CLAUDE_FLAGS.settingSources, CLAUDE_FLAGS.userSettingsOnly, CLAUDE_FLAGS.strictMcpConfig];
  for (const file of PROJECT_MEMORY_FILES) {
    const path = join(opts.cwd, file);
    if (existsSync(path)) args.push(CLAUDE_FLAGS.appendSystemPromptFile, path);
  }
  return args;
}

/**
 * Flags shared by every kind of run: permission mode, MCP, gate, model, extra directories.
 * @param {BuildOptions} opts
 * @param {string} prefix  file name prefix inside `filesDir`
 * @returns {{ args: string[], files: FileToWrite[] }}
 */
function commonFlags(opts, prefix) {
  /** @type {string[]} */
  const args = [];
  /** @type {FileToWrite[]} */
  const files = [];
  const permissionMode = opts.mode === "ro" ? CLAUDE_FLAGS.readOnlyMode : opts.settings.permissionMode;
  args.push(CLAUDE_FLAGS.permissionMode, permissionMode);
  const mcp = mcpFile(opts, `${prefix}mcp.json`);
  if (mcp) {
    files.push(mcp);
    args.push(CLAUDE_FLAGS.mcpConfig, mcp.path);
  }
  const settings = settingsFile(opts, `${prefix}claude-settings.json`);
  if (settings) {
    files.push(settings);
    args.push(CLAUDE_FLAGS.settings, settings.path);
  }
  if (opts.model) args.push(CLAUDE_FLAGS.model, opts.model);
  for (const dir of opts.writableRoots ?? []) args.push(CLAUDE_FLAGS.addDir, dir);
  return { args, files };
}

/**
 * @param {string} authKind
 * @param {string | null} secret
 * @param {string | null} home
 * @returns {Record<string, string>}
 */
function credentialEnvFor(authKind, secret, home) {
  if (authKind === "api_key" && secret) return { ANTHROPIC_API_KEY: secret };
  if (authKind === "oauth_token" && secret) return { CLAUDE_CODE_OAUTH_TOKEN: secret };
  if (authKind === "cli_login" && home) return { CLAUDE_CONFIG_DIR: home };
  return {};
}

/**
 * @param {BuildOptions} opts
 * @returns {Record<string, string>}
 */
const envFor = (opts) => ({
  ...opts.settings.env,
  ...(opts.account ? credentialEnvFor(opts.account.authKind, opts.account.secret, opts.account.home) : {}),
});

/**
 * @param {Record<string, any>} usage
 * @param {string | null} model
 */
const fromMessageUsage = (usage, model) =>
  usageEntry({
    model,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
  });

/**
 * `claude -p --output-format stream-json` events. The result's `modelUsage` and `total_cost_usd` cover the whole
 * session: a run that resumed one also carries the spend restored from its earlier runs.
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
export function parseClaudeLine(line) {
  const event = parseJsonLine(line);
  if (!event) return null;
  if (event.type === "system" && event.subtype === "init") {
    return { type: "session", sessionId: event.session_id, model: event.model };
  }
  if (event.type === "assistant" && event.message) {
    const message = event.message;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const text = blocks
      .filter((/** @type {any} */ block) => block?.type === "text")
      .map((/** @type {any} */ block) => String(block.text ?? ""))
      .join("");
    const tool = blocks.find((/** @type {any} */ block) => block?.type === "tool_use");
    /** @type {ProviderEvent} */
    const out = text || !tool ? { type: "text", text } : { type: "tool", name: tool.name, input: tool.input };
    if (message.usage) {
      out.usage = {
        scope: "partial",
        id: message.id,
        entries: [fromMessageUsage(message.usage, message.model ?? null)],
      };
    }
    return out;
  }
  if (event.type === "result") {
    const isError = event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success");
    /** @type {ProviderEvent} */
    const out = {
      type: "result",
      text: typeof event.result === "string" ? event.result : "",
      isError,
      sessionId: event.session_id,
    };
    const modelUsage = event.modelUsage && typeof event.modelUsage === "object" ? event.modelUsage : null;
    if (modelUsage && Object.keys(modelUsage).length > 0) {
      out.usage = {
        scope: "total",
        entries: Object.entries(modelUsage).map(([model, value]) =>
          usageEntry({
            model,
            inputTokens: value?.inputTokens,
            outputTokens: value?.outputTokens,
            cacheReadTokens: value?.cacheReadInputTokens,
            cacheWriteTokens: value?.cacheCreationInputTokens,
            costUsd: value?.costUSD,
          }),
        ),
      };
    } else if (event.usage) {
      out.usage = {
        scope: "total",
        entries: [{ ...fromMessageUsage(event.usage, null), costUsd: money(event.total_cost_usd) }],
      };
    }
    return out;
  }
  if (event.type === "error") {
    return { type: "error", message: String(event.message ?? event.error ?? "error") };
  }
  return null;
}

/** @returns {ProviderAdapter} */
export function createClaudeAdapter() {
  return {
    id: "claude",
    label: "Claude Code",
    capabilities: CAPABILITIES,
    capabilitiesFor: () => CAPABILITIES,
    checkRole: () => null,
    credentialEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"],
    credentialEnvFor,
    instructionsFile: "CLAUDE.md",
    sessionUsage: true,
    loginFiles: [".credentials.json"],
    login: {
      args: ["auth", "login"],
      note: "without a browser on this machine, open the printed URL elsewhere; add --console for API billing",
    },

    async detect(opts) {
      const command = opts.command ?? opts.settings?.command ?? "claude";
      const found = await detectVersion(command, opts.env);
      if (!found.installed) return found;
      const status = await runCommand(command, ["auth", "status"], { env: opts.env, timeoutMs: 15_000 });
      return { ...found, authenticated: status.code === 0 };
    },

    /** @returns {Invocation} */
    buildExec(opts) {
      const common = commonFlags(opts, "");
      return {
        command: opts.settings.command,
        args: [
          CLAUDE_FLAGS.print,
          CLAUDE_FLAGS.outputFormat,
          CLAUDE_FLAGS.streamJson,
          CLAUDE_FLAGS.verbose,
          ...jobIsolationFlags(opts),
          ...common.args,
          ...opts.settings.extraArgs,
        ],
        env: envFor(opts),
        stdin: "prompt",
        files: common.files,
        parser: "claude",
      };
    },

    buildInteractive(opts) {
      const common = commonFlags(opts, "orchestrator-");
      const args = [...(opts.resume ? [CLAUDE_FLAGS.continue] : []), ...common.args, ...opts.settings.extraArgs];
      if (opts.initialPrompt) args.push(opts.initialPrompt);
      return {
        command: opts.settings.command,
        args,
        env: envFor(opts),
        stdin: "ignore",
        files: common.files,
        parser: "claude",
      };
    },

    buildHeadlessTurn(opts) {
      const common = commonFlags(opts, "orchestrator-");
      return {
        command: opts.settings.command,
        args: [
          CLAUDE_FLAGS.print,
          CLAUDE_FLAGS.outputFormat,
          CLAUDE_FLAGS.streamJson,
          CLAUDE_FLAGS.verbose,
          ...(opts.sessionId ? [CLAUDE_FLAGS.resume, opts.sessionId] : []),
          ...common.args,
          ...opts.settings.extraArgs,
        ],
        env: envFor(opts),
        stdin: "prompt",
        files: common.files,
        parser: "claude",
      };
    },

    parseOutputLine: parseClaudeLine,

    paneHints: {
      busy: [...COMMON_BUSY],
      ready: [/\? for shortcuts/i, /^\s*[>❯]\s*$/m],
      dialog: [...COMMON_DIALOG, /Do you want to use this API key\?/],
    },
  };
}
