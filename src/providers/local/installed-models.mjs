import { z } from 'zod';

import {
  ollamaBrowserTags,
  ollamaDetail,
  readOllamaTags,
} from './ollama-tags.mjs';
import { errorText, getJson } from './runtime-http.mjs';

/** @import { LocalRuntime } from '../types.d.ts' */
/** @import { InstalledModel, RuntimeModels } from './types.d.ts' */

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
  const models = await readOllamaTags(url, fetcher, ollamaBrowserTags);
  let loaded = new Set();

  try {
    const ps = await getJson(fetcher, `${url}/api/ps`, ollamaLoaded);

    loaded = new Set(ps.models.map(model => model.name));
  } catch {
    // An older Ollama without /api/ps lists its models all the same.
  }

  return models.map(model => ({
    name: model.name,
    sizeBytes: model.size ?? null,
    detail: ollamaDetail(model.details) ?? null,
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
