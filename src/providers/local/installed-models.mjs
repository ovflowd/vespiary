import { z } from 'zod';

import { MAX_LISTED_MODELS } from './constants.mjs';
import { errorText, getJson } from './runtime-http.mjs';

/** @import { LocalRuntime } from '../types.d.ts' */
/** @import { InstalledModel, RuntimeModels } from './types.d.ts' */

const ollamaTags = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        size: z.number().nonnegative().optional(),
        modified_at: z.string().optional(),
        details: z
          .object({
            parameter_size: z.string().optional(),
            quantization_level: z.string().optional(),
          })
          .optional(),
      })
    )
    .default([]),
});

const ollamaLoaded = z.object({
  models: z.array(z.object({ name: z.string() })).default([]),
});

/**
 * A time Ollama wrote, in ms.
 *
 * @param {string | undefined} text - An ISO time
 * @returns {number | null} The time, or null
 */
const timeOf = text => {
  const ms = text ? Date.parse(text) : Number.NaN;

  return Number.isFinite(ms) ? ms : null;
};

/**
 * Ollama's models with their size, when each was pulled, and whether it is in
 * memory now.
 *
 * @param {string} url - Ollama's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<InstalledModel[]>} The models
 */
const ollamaModels = async (url, fetcher) => {
  const tags = await getJson(fetcher, `${url}/api/tags`, ollamaTags);
  let loaded = new Set();

  try {
    const ps = await getJson(fetcher, `${url}/api/ps`, ollamaLoaded);

    loaded = new Set(ps.models.map(model => model.name));
  } catch {
    // An older Ollama without /api/ps lists its models all the same.
  }

  return tags.models.slice(0, MAX_LISTED_MODELS).map(model => ({
    name: model.name,
    sizeBytes: model.size ?? null,
    detail:
      [model.details?.parameter_size, model.details?.quantization_level]
        .filter(Boolean)
        .join(' ') || null,
    modifiedAt: timeOf(model.modified_at),
    loaded: loaded.has(model.name),
  }));
};

/**
 * The MLX models `mlx_lm.server` can serve; it says nothing of their size.
 *
 * @param {LocalRuntime} runtime - The MLX runtime
 * @param {string} url - The server's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<InstalledModel[]>} The models
 */
const mlxModels = async (runtime, url, fetcher) => {
  const models = await runtime.listModels(url, fetcher);

  return models.map(model => ({
    name: model.name,
    sizeBytes: model.size ?? null,
    detail: model.detail ?? null,
    modifiedAt: null,
    loaded: false,
  }));
};

/**
 * A runtime's models on this node, or why it has none.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {{ url: string, supported: boolean, fetcher: typeof fetch }} input
 * - Its server, whether this node can run it and the fetch implementation
 * @returns {Promise<RuntimeModels>} What it has
 */
export const runtimeModels = async (runtime, { url, supported, fetcher }) => {
  const base = { runtime: runtime.id, url, supported };

  if (!supported) {
    return { ...base, running: false, error: null, models: [] };
  }

  try {
    const models = await (runtime.id === 'ollama'
      ? ollamaModels(url, fetcher)
      : mlxModels(runtime, url, fetcher));

    return { ...base, running: true, error: null, models };
  } catch (error) {
    return {
      ...base,
      running: false,
      error: errorText(error),
      models: [],
    };
  }
};
