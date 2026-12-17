import { COMMON_BUSY, COMMON_DIALOG } from '../constants.mjs';
import { capabilities } from '../utils.mjs';

/**
 * OpenCode CLI flags, checked against anomalyco/opencode v2.5.1
 * (`packages/cli/src/commands/commands.ts`,
 * `packages/cli/src/run/noninteractive.ts`). v2 (`@opencode/cli`) talks to a
 * background service unless `--standalone` is given, which every run (job or
 * orchestrator TUI) needs so its own environment (keys, config) applies; v1
 * (`opencode-ai`) has neither `--standalone` nor `--auto` and allows tools by
 * default.
 */
export const OPENCODE_FLAGS = Object.freeze({
  run: 'run',
  format: '--format',
  json: 'json',
  model: '-m',
  agent: '--agent',
  readOnlyAgent: 'plan',
  session: '--session',
  continue: '--continue',
  prompt: '--prompt',
  title: '--title',
  standalone: '--standalone',
  auto: '--auto',
});

/**
 * Inline config: a JSON document in this variable is merged over the user's
 * config (v1 and v2).
 */
export const OPENCODE_CONFIG_ENV = 'OPENCODE_CONFIG_CONTENT';

/**
 * API key variable OpenCode reads per model provider (models.dev `env`, checked
 * 2026-12).
 */
export const PROVIDER_KEY_ENV = Object.freeze({
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  xai: 'XAI_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  'perplexity-agent': 'PERPLEXITY_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  groq: 'GROQ_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  togetherai: 'TOGETHER_API_KEY',
  'fireworks-ai': 'FIREWORKS_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
});

export const OPENCODE_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  mcp: true,
});

export const OPENCODE_PANE_HINTS = Object.freeze({
  busy: [...COMMON_BUSY, /\besc interrupt\b/i],
  ready: [/ctrl\+p commands/i, /\btab agents\b/i],
  dialog: [...COMMON_DIALOG, /Permission required/i, /Allow (once|always)/i],
  // Its TUI has no history markers to tell the newest reply from scrollback:
  // no pane detection; headless turns still report a limit.
  limited: [],
  prompt: [],
  reply: [],
  login: [],
  setup: [],
});
