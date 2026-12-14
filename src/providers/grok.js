import { join } from "node:path";

import { runCommand } from "../core/process.js";
import { buildOpencodeInvocation, createOpencodeAdapter, OPENCODE_PANE_HINTS, parseOpencodeLine } from "./opencode.js";
import { capabilities, detectVersion, money, parseJsonLine, usageEntry } from "./shared.js";

/** @import { BuildOptions, DetectResult, Invocation, ProviderAdapter, ProviderEvent } from './types.js' */

/**
 * Grok Build (`grok`, xai-org/grok-build), xAI's official coding agent CLI. Flags checked against its user guide
 * (`docs/user-guide/14-headless-mode.md`, `07-mcp-servers.md`, `10-hooks.md`, `22-permissions-and-safety.md`,
 * 2026-12). Headless mode never reads stdin, so the prompt goes in with `--prompt-file`. `--trust` grants folder trust,
 * without which Grok loads no project instructions (the orchestrator's AGENTS.md) at startup; it also enables the
 * folder's MCP servers, hooks and permission rules, so only the orchestrator's own directory gets it, never a job's
 * checkout.
 */
export const GROK_FLAGS = Object.freeze({
  promptFile: "--prompt-file",
  outputFormat: "--output-format",
  streamingJson: "streaming-json",
  cwd: "--cwd",
  model: "-m",
  resume: "-r",
  continue: "-c",
  permissionMode: "--permission-mode",
  rwPermissionMode: "bypassPermissions",
  roPermissionMode: "dontAsk",
  noAutoUpdate: "--no-auto-update",
  trust: "--trust",
});

/** Env names the per-account `config.toml` expands at load time (Grok expands `${VAR}` in `[mcp_servers.*]`). */
export const GROK_MCP_ENV = Object.freeze({ url: "VESPIARY_MCP_URL", token: "VESPIARY_TOKEN" });

const CLI_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  sandbox: true,
  mcp: true,
});

export const GROK_MCP_CONFIG = `# Written by Vespiary: its MCP server, with URL and token taken from the job's environment.
[mcp_servers.vespiary]
url = "\${${GROK_MCP_ENV.url}}"
headers = { "Authorization" = "Bearer \${${GROK_MCP_ENV.token}}" }
`;

/**
 * @param {string} authKind
 * @param {string | null} secret
 * @param {string | null} home
 * @returns {Record<string, string>}
 */
function cliCredentialEnv(authKind, secret, home) {
  /** @type {Record<string, string>} */
  const env = home ? { GROK_HOME: home } : {};
  if (authKind === "api_key" && secret) env.XAI_API_KEY = secret;
  return env;
}

/**
 * @param {Record<string, any>} settings
 * @param {import('./types.js').DetectResult | null | undefined} detected
 * @returns {'cli' | 'opencode'}
 */
export function grokBackend(settings, detected) {
  if (settings.via === "cli" || settings.via === "opencode") return settings.via;
  return detected?.via ?? "cli";
}

/**
 * @param {string | null | undefined} model
 * @returns {string | null}
 */
export const grokOpencodeModel = (model) => {
  if (!model) return null;
  return model.startsWith("xai/") ? model : `xai/${model}`;
};

/**
 * Grok `--output-format streaming-json`: text/thought chunks, tool_call(_update), one `usage` line per model
 * response (uncached `input_tokens`), and a final `end` with the run's totals and cost.
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
export function parseGrokCliLine(line) {
  const event = parseJsonLine(line);
  if (!event) return null;
  switch (event.type) {
    case "text":
      return typeof event.data === "string" ? { type: "text", text: event.data } : null;
    case "tool_call":
      return { type: "tool", name: String(event.toolName ?? event.title ?? "tool"), input: event.rawInput };
    case "usage": {
      const usage = event.usage ?? {};
      return {
        type: "usage",
        usage: {
          scope: "partial",
          id: event.messageId,
          entries: [
            usageEntry({
              inputTokens: usage.input_tokens,
              outputTokens: usage.output_tokens,
              cacheReadTokens: usage.cache_read_input_tokens,
              cacheWriteTokens: usage.cache_creation_input_tokens,
              reasoningTokens: usage.reasoning_tokens,
            }),
          ],
        },
      };
    }
    case "end": {
      /** @type {ProviderEvent} */
      const out = {
        type: "result",
        isError: event.stopReason === "refusal" || event.stopReason === "cancelled",
        sessionId: event.sessionId,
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
          entries: [
            usageEntry({
              inputTokens: event.usage.input_tokens,
              outputTokens: event.usage.output_tokens,
              cacheReadTokens: event.usage.cache_read_input_tokens,
              cacheWriteTokens: event.usage.cache_creation_input_tokens,
              reasoningTokens: event.usage.reasoning_tokens,
              costUsd: money(event.total_cost_usd),
            }),
          ],
        };
      }
      return out;
    }
    case "error":
      return { type: "error", message: String(event.message ?? "error") };
    default:
      return null;
  }
}

/**
 * Lines from either backend: Grok Build's stream, or OpenCode's when `via` resolved to opencode.
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
export function parseGrokLine(line) {
  const event = parseJsonLine(line);
  if (!event) return null;
  if (event.part !== undefined || event.type === "step_start" || event.type === "step_finish") {
    return parseOpencodeLine(line);
  }
  return parseGrokCliLine(line);
}

/**
 * @param {BuildOptions} opts
 * @param {'exec' | 'interactive' | 'headless'} kind
 * @returns {Invocation}
 */
function buildCli(opts, kind) {
  const command = opts.settings.command ?? "grok";
  const orchestrator = kind !== "exec";
  if (orchestrator && opts.mcp && !opts.account?.home) {
    throw new TypeError(
      "Grok Build reads MCP servers only from GROK_HOME/config.toml, so the Grok orchestrator needs a Grok account " +
        "for Vespiary's tools: vespiary accounts add grok --cli-login (or --api-key)",
    );
  }
  /** @type {string[]} */
  const args = [];
  /** @type {Invocation['files']} */
  const files = [];
  if (kind !== "interactive") {
    const promptFile = headlessPromptFile(opts, files);
    args.push(GROK_FLAGS.promptFile, promptFile, GROK_FLAGS.outputFormat, GROK_FLAGS.streamingJson);
    args.push(GROK_FLAGS.noAutoUpdate);
    if (kind === "headless" && opts.sessionId) args.push(GROK_FLAGS.resume, opts.sessionId);
  } else if (opts.resume) {
    args.push(GROK_FLAGS.continue);
  }
  if (orchestrator) args.push(GROK_FLAGS.trust);
  args.push(GROK_FLAGS.cwd, opts.cwd);
  args.push(GROK_FLAGS.permissionMode, opts.mode === "ro" ? GROK_FLAGS.roPermissionMode : GROK_FLAGS.rwPermissionMode);
  const model = opts.model ?? opts.settings.model;
  if (model) args.push(GROK_FLAGS.model, model.replace(/^xai\//, ""));
  args.push(...opts.settings.extraArgs);
  if (kind === "interactive" && opts.initialPrompt) args.push(opts.initialPrompt);

  /** @type {Record<string, string>} */
  const env = {
    ...opts.settings.env,
    ...(opts.account ? cliCredentialEnv(opts.account.authKind, opts.account.secret, opts.account.home) : {}),
  };
  // MCP lives in GROK_HOME/config.toml; without an account home there is no config of ours to put it in, and the
  // operator's own ~/.grok is never edited behind their back, so a job on the operator's login runs without MCP.
  if (opts.mcp && opts.account?.home) {
    files.push({
      path: join(opts.account.home, "config.toml"),
      content: GROK_MCP_CONFIG,
      mode: 0o600,
      onlyIfMissing: true,
    });
    env[GROK_MCP_ENV.url] = opts.mcp.url;
    env[GROK_MCP_ENV.token] = opts.mcp.token;
  }
  return { command, args, env, stdin: "ignore", files, parser: "grok" };
}

/**
 * The executor hands jobs a prompt file; an orchestrator turn brings its prompt as text, which goes into a 0600 file
 * of the run's own directory.
 * @param {BuildOptions} opts
 * @param {Invocation['files']} files  receives the file to write
 * @returns {string}
 */
function headlessPromptFile(opts, files) {
  if (opts.promptFile) return opts.promptFile;
  if (opts.initialPrompt === undefined || !opts.filesDir) {
    throw new TypeError("grok headless runs need promptFile, or initialPrompt and filesDir");
  }
  const path = join(opts.filesDir, "orchestrator-prompt.md");
  files.push({ path, content: opts.initialPrompt, mode: 0o600 });
  return path;
}

/**
 * @param {BuildOptions} opts
 * @param {'exec' | 'interactive' | 'headless'} kind
 * @returns {Invocation}
 */
function buildViaOpencode(opts, kind) {
  const opencode = opts.allProviders?.opencode ?? {};
  const model = grokOpencodeModel(opts.model ?? opts.settings.model);
  if (!model) throw new TypeError("Grok through OpenCode needs a model: set providers.grok.model (e.g. grok-4.7)");
  return buildOpencodeInvocation(opts, {
    kind,
    command: opencode.command ?? "opencode",
    model,
    parser: "grok",
    extraArgs: [...(opencode.extraArgs ?? []), ...opts.settings.extraArgs],
    env: { ...opencode.env, ...opts.settings.env },
  });
}

/**
 * Grok Build prints a version for `--version`; its `--help` names the `streaming-json` format. Another program
 * called `grok` (there are community CLIs) fails that check, and `via: auto` then falls back to OpenCode.
 * @param {string} command
 * @param {Record<string, string> | undefined} env
 * @returns {Promise<DetectResult>}
 */
async function detectGrokBuild(command, env) {
  const found = await detectVersion(command, env);
  if (!found.installed) return found;
  const help = await runCommand(command, ["--help"], { env, timeoutMs: 15_000 });
  if (!`${help.stdout}${help.stderr}`.includes("streaming-json")) {
    return { installed: false, detail: `${command} is not Grok Build (no streaming-json output format)` };
  }
  return { ...found, via: "cli" };
}

/**
 * One set for both backends: Grok Build's TUI (strings from the 1.0.x binary: Esc never cancels a turn, the working
 * footer says "send a message to interrupt") and OpenCode's, whose strings Grok Build does not print.
 */
const GROK_PANE_HINTS = Object.freeze({
  busy: [/send a message to interrupt/i, ...OPENCODE_PANE_HINTS.busy],
  ready: [...OPENCODE_PANE_HINTS.ready],
  dialog: [...OPENCODE_PANE_HINTS.dialog],
});

/** @returns {ProviderAdapter} */
export function createGrokAdapter() {
  const opencode = createOpencodeAdapter();
  return {
    id: "grok",
    label: "Grok",
    capabilities: CLI_CAPABILITIES,
    capabilitiesFor: (settings, detected) =>
      grokBackend(settings, detected) === "cli" ? { ...CLI_CAPABILITIES } : opencode.capabilitiesFor(settings),
    checkRole(query) {
      if (query.settings.via === "opencode" && !(query.model ?? query.settings.model)) {
        return "Grok through OpenCode needs a model: set providers.grok.model (for example grok-4.7)";
      }
      return null;
    },
    credentialEnv: ["XAI_API_KEY", "GROK_HOME"],
    credentialEnvFor: cliCredentialEnv,
    instructionsFile: "AGENTS.md",
    loginFiles: ["auth.json"],
    login: { args: ["login", "--device-auth"], note: "needs xAI's Grok CLI (providers.grok.via cli or auto)" },

    async detect(opts) {
      const settings = opts.settings ?? { via: "auto" };
      const opencodeCommand = opts.allProviders?.opencode?.command ?? "opencode";
      if (settings.via !== "opencode") {
        const cli = await detectGrokBuild(opts.command ?? settings.command ?? "grok", opts.env);
        if (cli.installed || settings.via === "cli") return cli;
      }
      const viaOpencode = await detectVersion(opencodeCommand, opts.env);
      return viaOpencode.installed ? { ...viaOpencode, via: "opencode" } : viaOpencode;
    },

    buildExec(opts) {
      return grokBackend(opts.settings, opts.detected) === "cli"
        ? buildCli(opts, "exec")
        : buildViaOpencode(opts, "exec");
    },

    buildInteractive(opts) {
      return grokBackend(opts.settings, opts.detected) === "cli"
        ? buildCli(opts, "interactive")
        : buildViaOpencode(opts, "interactive");
    },

    buildHeadlessTurn(opts) {
      return grokBackend(opts.settings, opts.detected) === "cli"
        ? buildCli(opts, "headless")
        : buildViaOpencode(opts, "headless");
    },

    parseOutputLine: parseGrokLine,

    paneHints: GROK_PANE_HINTS,
  };
}
