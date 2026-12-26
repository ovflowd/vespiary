import { MINUTE_MS } from '#core/constants.mjs';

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

/**
 * How long a server may take to accept a connection, for its owner to show.
 * Less than a status call has, so that the reason gets through.
 */
export const ACCEPT_WAIT_MS = 2_000;

/** The user Ollama's own installer and the distributions run it as. */
export const OLLAMA_USER = 'ollama';

/** `providers.<id>.serverUser` for a server whoever runs it. */
export const ANY_SERVER_USER = '*';

/** What Linux shows for every user a container's user namespace lacks. */
export const OVERFLOW_UID = 65_534;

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

/** The capabilities the model catalogue tags models with. */
export const CATALOGUE_TAGS = /** @type {const} */ ([
  'tools',
  'thinking',
  'vision',
  'embedding',
]);

/**
 * A model needs about this much more memory than its download at its default
 * context: the context cache and the runtime's own share.
 */
export const MEMORY_OVERHEAD = 1.2;

/** The share of unified memory macOS lets the GPU wire, up to 36 GB. */
export const UNIFIED_GPU_SHARE = 2 / 3;

/** How long a pull may take before it is given up. */
export const PULL_TIMEOUT_MS = 6 * 60 * MINUTE_MS;

/** How long a remove call to a runtime may take. */
export const REMOVE_TIMEOUT_MS = 30_000;

/** How many finished pulls a node keeps showing. */
export const FINISHED_PULLS_KEPT = 20;
