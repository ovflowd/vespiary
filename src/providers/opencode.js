import { COMMON_BUSY, COMMON_DIALOG, capabilities, count, detectVersion, parseJsonLine, usageEntry } from "./shared.js";

/** @import { BuildOptions, Capabilities, Invocation, ProviderAdapter, ProviderEvent } from './types.js' */

/**
 * OpenCode CLI flags, checked against anomalyco/opencode v2.5.1 (`packages/cli/src/commands/commands.ts`,
 * `packages/cli/src/run/noninteractive.ts`). v2 (`@opencode/cli`) talks to a background service unless
 * `--standalone` is given, which every run (job or orchestrator TUI) needs so its own environment (keys, config)
 * applies; v1 (`opencode-ai`) has neither `--standalone` nor `--auto` and allows tools by default.
 */
export const OPENCODE_FLAGS = Object.freeze({
  run: "run",
  format: "--format",
  json: "json",
  model: "-m",
  agent: "--agent",
  readOnlyAgent: "plan",
  session: "--session",
  continue: "--continue",
  prompt: "--prompt",
  title: "--title",
  standalone: "--standalone",
  auto: "--auto",
});

/** Inline config: a JSON document in this variable is merged over the user's config (v1 and v2). */
export const OPENCODE_CONFIG_ENV = "OPENCODE_CONFIG_CONTENT";

/** API key variable OpenCode reads per model provider (models.dev `env`, checked 2026-12). */
export const PROVIDER_KEY_ENV = Object.freeze({
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  xai: "XAI_API_KEY",
  perplexity: "PERPLEXITY_API_KEY",
  "perplexity-agent": "PERPLEXITY_API_KEY",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  togetherai: "TOGETHER_API_KEY",
  "fireworks-ai": "FIREWORKS_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
});

const CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  mcp: true,
});

/** @param {string | undefined} version */
export const isOpencodeV1 = (version) =>
  version !== undefined && (version.startsWith("0.") || version.startsWith("1."));

/**
 * @param {string | null | undefined} model  `provider/model`
 * @returns {string | null}
 */
export const modelProvider = (model) => (model && model.includes("/") ? model.slice(0, model.indexOf("/")) : null);

/**
 * @param {string} authKind
 * @param {string | null} secret
 * @param {string | null} _home
 * @param {string | null} [model]
 * @returns {Record<string, string>}
 */
export function opencodeCredentialEnv(authKind, secret, _home, model) {
  if (authKind !== "api_key" || !secret) return {};
  const provider = modelProvider(model);
  const name = provider ? PROVIDER_KEY_ENV[/** @type {keyof typeof PROVIDER_KEY_ENV} */ (provider)] : undefined;
  return name ? { [name]: secret } : {};
}

/**
 * The env carrying an API-key account's key. OpenCode picks the variable by the model's provider, so a key with no
 * model, or for a provider not in `PROVIDER_KEY_ENV`, would be dropped without a word: refuse the run instead.
 * @param {BuildOptions['account']} account
 * @param {string | null} model
 * @returns {Record<string, string>}
 */
function accountEnv(account, model) {
  if (!account) return {};
  const env = opencodeCredentialEnv(account.authKind, account.secret, null, model);
  if (account.authKind !== "api_key" || !account.secret || Object.keys(env).length > 0) return env;
  const provider = modelProvider(model);
  const known = Object.keys(PROVIDER_KEY_ENV).join(", ");
  throw new TypeError(
    provider
      ? `OpenCode provider "${provider}" has no known API key variable, so account ${account.id} cannot pass its key ` +
          `(known providers: ${known}); use a --cli-login account (opencode auth login) for it`
      : `OpenCode picks the API key variable by the model's provider: set a provider/model (for example ` +
          `anthropic/claude-sonnet-5) for account ${account.id}`,
  );
}

/**
 * Inline OpenCode config with the Vespiary MCP server. v2 nests servers under `mcp.servers`; v1 keys them directly.
 * @param {{ version?: string, model?: string | null, mcp?: { url: string, token: string } | null, mode?: 'rw' | 'ro' }} input
 */
export function opencodeConfig(input) {
  /** @type {Record<string, any>} */
  const config = {};
  if (input.model) config.model = input.model;
  const v1 = isOpencodeV1(input.version);
  if (input.mcp) {
    const server = {
      type: "remote",
      url: input.mcp.url,
      headers: { Authorization: `Bearer ${input.mcp.token}` },
    };
    config.mcp = v1 ? { vespiary: { ...server, enabled: true } } : { servers: { vespiary: server } };
  }
  if (v1 && input.mode === "ro") config.permission = { edit: "deny" };
  return config;
}

/**
 * @typedef {object} OpencodeRun
 * @property {'exec' | 'interactive' | 'headless'} kind
 * @property {string} command
 * @property {string | null} model           `provider/model`
 * @property {string} parser
 * @property {string[]} extraArgs
 * @property {Record<string, string>} env    non-secret provider env from settings
 */

/**
 * @param {BuildOptions} opts
 * @param {OpencodeRun} run
 * @returns {Invocation}
 */
export function buildOpencodeInvocation(opts, run) {
  const version = opts.detected?.version;
  const v1 = isOpencodeV1(version);
  /** @type {string[]} */
  const args = [];
  if (run.kind === "interactive") {
    if (!v1) args.push(OPENCODE_FLAGS.standalone, OPENCODE_FLAGS.auto);
    if (opts.resume) args.push(OPENCODE_FLAGS.continue);
    if (opts.initialPrompt) args.push(OPENCODE_FLAGS.prompt, opts.initialPrompt);
  } else {
    args.push(OPENCODE_FLAGS.run, OPENCODE_FLAGS.format, OPENCODE_FLAGS.json);
    if (!v1) args.push(OPENCODE_FLAGS.standalone, OPENCODE_FLAGS.auto);
    if (run.model) args.push(OPENCODE_FLAGS.model, run.model);
    if (run.kind === "headless" && opts.sessionId) args.push(OPENCODE_FLAGS.session, opts.sessionId);
  }
  if (opts.mode === "ro") args.push(OPENCODE_FLAGS.agent, OPENCODE_FLAGS.readOnlyAgent);
  args.push(...run.extraArgs);
  const config = opencodeConfig({ version, model: run.model, mcp: opts.mcp, mode: opts.mode });
  return {
    command: run.command,
    args,
    env: {
      ...run.env,
      ...accountEnv(opts.account, run.model),
      [OPENCODE_CONFIG_ENV]: JSON.stringify(config),
    },
    stdin: run.kind === "interactive" ? "ignore" : "prompt",
    files: [],
    parser: run.parser,
  };
}

/**
 * `opencode run --format json` events: step_start, text, reasoning, tool_use, step_finish (tokens and cost of one
 * model step), error. `tokens.input` excludes cache reads, and `tokens.output` excludes `tokens.reasoning`, which
 * Vespiary counts as part of the output.
 * @param {string} line
 * @returns {ProviderEvent | null}
 */
export function parseOpencodeLine(line) {
  const event = parseJsonLine(line);
  if (!event) return null;
  const part = event.part ?? {};
  switch (event.type) {
    case "step_start":
      return { type: "session", sessionId: event.sessionID };
    case "text":
      return { type: "text", text: String(part.text ?? "") };
    case "tool_use":
      return { type: "tool", name: String(part.tool ?? "tool"), input: part.state?.input };
    case "step_finish": {
      const tokens = part.tokens ?? {};
      return {
        type: "usage",
        usage: {
          scope: "partial",
          id: part.messageID ?? part.id,
          entries: [
            usageEntry({
              inputTokens: tokens.input,
              outputTokens: count(tokens.output) + count(tokens.reasoning),
              reasoningTokens: tokens.reasoning,
              cacheReadTokens: tokens.cache?.read,
              cacheWriteTokens: tokens.cache?.write,
              costUsd: part.cost,
            }),
          ],
        },
      };
    }
    case "error":
      return {
        type: "error",
        message: String(event.error?.message ?? event.error?.data?.message ?? event.error?.name ?? "error"),
      };
    default:
      return null;
  }
}

export const OPENCODE_PANE_HINTS = Object.freeze({
  busy: [...COMMON_BUSY, /\besc interrupt\b/i],
  ready: [/ctrl\+p commands/i, /\btab agents\b/i],
  dialog: [...COMMON_DIALOG, /Permission required/i, /Allow (once|always)/i],
});

/**
 * @param {Capabilities} caps
 * @returns {Capabilities}
 */
const copy = (caps) => ({ ...caps });

/** @returns {ProviderAdapter} */
export function createOpencodeAdapter() {
  return {
    id: "opencode",
    label: "OpenCode",
    capabilities: CAPABILITIES,
    capabilitiesFor: () => copy(CAPABILITIES),
    checkRole(query) {
      const model = query.model ?? null;
      if (model && !modelProvider(model)) {
        return `OpenCode models are written provider/model (for example anthropic/claude-sonnet-5), got "${model}"`;
      }
      return null;
    },
    credentialEnv: Object.values(PROVIDER_KEY_ENV),
    credentialEnvFor: opencodeCredentialEnv,
    instructionsFile: "AGENTS.md",
    loginFiles: [],
    login: { args: ["auth", "login"], note: "OpenCode keeps one login per user, shared by every cli_login account" },

    async detect(opts) {
      return detectVersion(opts.command ?? opts.settings?.command ?? "opencode", opts.env);
    },

    buildExec(opts) {
      return buildOpencodeInvocation(opts, runFor(opts, "exec"));
    },

    buildInteractive(opts) {
      return buildOpencodeInvocation(opts, runFor(opts, "interactive"));
    },

    buildHeadlessTurn(opts) {
      return buildOpencodeInvocation(opts, runFor(opts, "headless"));
    },

    parseOutputLine: parseOpencodeLine,
    paneHints: {
      busy: [...OPENCODE_PANE_HINTS.busy],
      ready: [...OPENCODE_PANE_HINTS.ready],
      dialog: [...OPENCODE_PANE_HINTS.dialog],
    },
  };
}

/**
 * @param {BuildOptions} opts
 * @param {OpencodeRun['kind']} kind
 * @returns {OpencodeRun}
 */
function runFor(opts, kind) {
  return {
    kind,
    command: opts.settings.command,
    model: opts.model ?? null,
    parser: "opencode",
    extraArgs: opts.settings.extraArgs,
    env: opts.settings.env,
  };
}
