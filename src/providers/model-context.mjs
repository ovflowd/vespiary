import modelLists from './model-lists.json' with { type: 'json' };

/**
 * @param {string} provider - Provider id
 * @param {string} target - Full model id
 * @returns {number|null} Documented capacity when the provider omits it
 */
export const contextSize = (provider, target) => {
  if (provider === 'opencode') {
    if (target.startsWith('anthropic/')) {
      return claudeWindow(target.slice('anthropic/'.length));
    }
    return target.startsWith('openai/')
      ? openaiWindow(target.slice('openai/'.length))
      : null;
  }
  if (provider === 'claude') {
    return claudeWindow(target);
  }
  // https://docs.x.ai/developers/models/grok-4.3 and grok-4.20-reasoning
  if (
    provider === 'grok' &&
    ['grok-4.3', 'grok-4.20-reasoning'].includes(target)
  ) {
    return 1000000;
  }
  return provider === 'codex' ? openaiWindow(target) : null;
};

/**
 * https://code.claude.com/docs/en/model-config#extended-context
 * @param {string} name - Model or explicit extended-context choice
 * @returns {number|null} Claude Code window
 */
const claudeWindow = name => {
  if (
    /\[1m\]$|^claude-(opus-(4-[78]|5)|sonnet-5|haiku-5-5|fable-5)\b/i.test(name)
  ) {
    return 1000000;
  }
  return /^claude-(?:opus|sonnet|haiku)-4-[56]\b/.test(name) ? 200000 : null;
};

/**
 * Published capacities at https://developers.openai.com/api/docs/models
 * @param {string} name - Model id
 * @returns {number|null} Window for a checked release
 */
const openaiWindow = name => {
  if (!modelLists.openai.includes(name)) {
    return null;
  }
  if (/^gpt-(?:6(?:\.\d)?-|5\.[45]$|5\.6-sol$)/.test(name)) {
    return 1050000;
  }
  return /^gpt-5(?:$|-codex$|\.[123](?:-|$)|\.4-mini$)/.test(name)
    ? 400000
    : null;
};
