import { buildOpencodeInvocation, OPENCODE_PANE_HINTS, opencodeCredentialEnv, parseOpencodeLine } from "./opencode.js";
import { capabilities, detectVersion } from "./shared.js";

/** @import { BuildOptions, Invocation, ProviderAdapter } from './types.js' */

/**
 * Perplexity runs through OpenCode. Its Sonar models (`perplexity/sonar*`, the Chat Completions API) cannot call
 * tools: they answer from web search only, so they can do read-only research jobs but cannot edit code, review a
 * worktree or orchestrate. The Agent API (`perplexity-agent/<vendor>/<model>`, OpenAI-compatible, tool calling) can
 * do all of that. Checked against models.dev (`tool_call`) and docs.perplexity.ai (2026-12).
 */
const RESEARCH_ONLY = capabilities({ swarm: true, headless: true });
const AGENT = capabilities({ orchestrator: true, swarm: true, headless: true, interactive: true, mcp: true });

/**
 * `sonar-pro` → `perplexity/sonar-pro`; `anthropic/claude-sonnet-5` → `perplexity-agent/anthropic/claude-sonnet-5`.
 * Perplexity's own Agent API models share the `perplexity/` vendor prefix with Sonar ids, so only
 * `perplexity/sonar*` stays on the Sonar provider: `perplexity/kimi-k3` → `perplexity-agent/perplexity/kimi-k3`.
 * Fully qualified `perplexity-agent/...` ids pass through.
 * @param {string | null | undefined} model
 * @returns {string | null}
 */
export function perplexityModel(model) {
  if (!model) return null;
  if (model.startsWith("perplexity-agent/") || model.startsWith("perplexity/sonar")) return model;
  return model.includes("/") ? `perplexity-agent/${model}` : `perplexity/${model}`;
}

/** @param {string | null} model */
export const perplexityCanUseTools = (model) => Boolean(model?.startsWith("perplexity-agent/"));

/**
 * @param {BuildOptions} opts
 * @param {'exec' | 'interactive' | 'headless'} kind
 * @returns {Invocation}
 */
function build(opts, kind) {
  const opencode = opts.allProviders?.opencode ?? {};
  const model = perplexityModel(opts.model ?? opts.settings.model);
  return buildOpencodeInvocation(opts, {
    kind,
    command: opencode.command ?? "opencode",
    model,
    parser: "perplexity",
    extraArgs: [...(opencode.extraArgs ?? []), ...opts.settings.extraArgs],
    env: { ...opencode.env, ...opts.settings.env },
  });
}

/** @returns {ProviderAdapter} */
export function createPerplexityAdapter() {
  return {
    id: "perplexity",
    label: "Perplexity",
    capabilities: AGENT,
    capabilitiesFor: (settings) => ({
      ...(perplexityCanUseTools(perplexityModel(settings.model)) ? AGENT : RESEARCH_ONLY),
    }),
    checkRole(query) {
      const model = perplexityModel(query.model ?? query.settings.model);
      if (perplexityCanUseTools(model)) return null;
      const why = `Perplexity model ${model ?? "(none)"} cannot call tools`;
      const fix = "use a Perplexity Agent API model such as perplexity-agent/anthropic/claude-sonnet-5";
      if (query.role === "orchestrator") return `${why}, so it cannot orchestrate: ${fix}, or another provider`;
      if (query.role === "review") return `${why}, so it cannot read a worktree to review it: ${fix}`;
      if (query.jobMode !== "ro") return `${why}: it can only run read-only research jobs (mode ro); ${fix} for coding`;
      return null;
    },
    credentialEnv: ["PERPLEXITY_API_KEY"],
    credentialEnvFor: (authKind, secret, home) => opencodeCredentialEnv(authKind, secret, home, "perplexity/sonar"),
    instructionsFile: "AGENTS.md",
    loginFiles: [],
    login: null,

    async detect(opts) {
      return detectVersion(opts.command ?? opts.allProviders?.opencode?.command ?? "opencode", opts.env);
    },

    buildExec: (opts) => build(opts, "exec"),
    buildInteractive: (opts) => build(opts, "interactive"),
    buildHeadlessTurn: (opts) => build(opts, "headless"),
    parseOutputLine: parseOpencodeLine,
    paneHints: {
      busy: [...OPENCODE_PANE_HINTS.busy],
      ready: [...OPENCODE_PANE_HINTS.ready],
      dialog: [...OPENCODE_PANE_HINTS.dialog],
    },
  };
}
