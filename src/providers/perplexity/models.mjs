import { AGENT_PREFIX, SONAR_PREFIX } from './constants.mjs';

/**
 * Maps a configured model to its OpenCode id: `sonar-pro` →
 * `perplexity/sonar-pro`; `anthropic/claude-sonnet-5` →
 * `perplexity-agent/anthropic/claude-sonnet-5`. Perplexity's own Agent API
 * models share the `perplexity/` vendor prefix with Sonar ids, so only
 * `perplexity/sonar*` stays on the Sonar provider: `perplexity/kimi-k3` →
 * `perplexity-agent/perplexity/kimi-k3`. Fully qualified `perplexity-agent/...`
 * ids pass through.
 *
 * @param {string | null | undefined} model - The configured model
 * @returns {string | null} The OpenCode model id, or null without a model
 */
export const perplexityModel = model => {
  if (!model) {
    return null;
  }

  if (model.startsWith(AGENT_PREFIX) || model.startsWith(SONAR_PREFIX)) {
    return model;
  }

  return model.includes('/')
    ? `${AGENT_PREFIX}${model}`
    : `perplexity/${model}`;
};

/**
 * Whether a model runs on the Agent API, the only Perplexity API that calls
 * tools.
 *
 * @param {string | null} model - An OpenCode model id
 * @returns {boolean} True for `perplexity-agent/` models
 */
export const perplexityCanUseTools = model =>
  Boolean(model?.startsWith(AGENT_PREFIX));
