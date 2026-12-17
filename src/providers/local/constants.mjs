import { capabilities } from '../utils.mjs';

/**
 * A local model can call tools through OpenCode, so it can fill every role;
 * how well it does depends on the model, which the docs say plainly.
 */
export const LOCAL_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  mcp: true,
});

/** How long a status call to a local runtime's server may take. */
export const RUNTIME_PROBE_TIMEOUT_MS = 3_000;

/** At most this many models are listed, so a huge cache stays readable. */
export const MAX_LISTED_MODELS = 200;

/**
 * The package OpenCode loads for an OpenAI-compatible server. OpenCode 2 maps
 * this v1 name to its own native provider (checked in @opencode/cli 2.6.1).
 */
export const OPENAI_COMPATIBLE_PACKAGE = '@ai-sdk/openai-compatible';

/** Ollama's own default origin, which OpenCode 2's built-in provider uses. */
export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';

/** `mlx_lm.server`'s default origin. */
export const MLX_DEFAULT_URL = 'http://127.0.0.1:8080';

/** MLX runs on Apple silicon only. */
export const MLX_PLATFORMS = Object.freeze(['darwin-arm64']);
