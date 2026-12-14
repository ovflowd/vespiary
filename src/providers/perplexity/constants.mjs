import { capabilities } from '../utils.mjs';

/**
 * Perplexity runs through OpenCode. Its Sonar models (`perplexity/sonar*`, the
 * Chat Completions API) cannot call tools: they answer from web search only,
 * so they can do read-only research jobs but cannot edit code, review a
 * worktree or orchestrate. The Agent API (`perplexity-agent/<vendor>/<model>`,
 * OpenAI-compatible, tool calling) can do all of that. Checked against
 * models.dev (`tool_call`) and docs.perplexity.ai (2026-12).
 */
export const RESEARCH_ONLY_CAPABILITIES = capabilities({
  swarm: true,
  headless: true,
});

export const AGENT_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  mcp: true,
});

export const SONAR_PREFIX = 'perplexity/sonar';
export const AGENT_PREFIX = 'perplexity-agent/';

/**
 * The model the credential env is resolved for: every Perplexity key is the
 * same variable.
 */
export const CREDENTIAL_MODEL = 'perplexity/sonar';

export const AGENT_MODEL_FIX =
  'use a Perplexity Agent API model such as perplexity-agent/anthropic/claude-sonnet-5';
