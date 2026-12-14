import { XAI_MODEL_PREFIX } from './constants.mjs';

/**
 * @import {
 *   DetectResult,
 *   GrokBackend,
 *   ProviderSettings,
 * } from '../types.d.ts'
 */

/**
 * Which backend runs Grok: the one `via` names, else what detection found,
 * else Grok Build.
 *
 * @param {ProviderSettings} settings - The `providers.grok` settings
 * @param {DetectResult | null | undefined} detected - What detection found
 * @returns {GrokBackend} The backend
 */
export const grokBackend = (settings, detected) => {
  if (settings.via === 'cli' || settings.via === 'opencode') {
    return settings.via;
  }

  return detected?.via ?? 'cli';
};

/**
 * A Grok model id as OpenCode names it.
 *
 * @param {string | null | undefined} model - A Grok model, with or without
 * `xai/`
 * @returns {string | null} The `xai/` model, or null without a model
 */
export const grokOpencodeModel = model => {
  if (!model) {
    return null;
  }

  return model.startsWith(XAI_MODEL_PREFIX)
    ? model
    : `${XAI_MODEL_PREFIX}${model}`;
};

/**
 * A Grok model id as Grok Build names it, without OpenCode's `xai/` prefix.
 *
 * @param {string} model - A Grok model, with or without `xai/`
 * @returns {string} The bare model id
 */
export const grokCliModel = model =>
  model.startsWith(XAI_MODEL_PREFIX)
    ? model.slice(XAI_MODEL_PREFIX.length)
    : model;
