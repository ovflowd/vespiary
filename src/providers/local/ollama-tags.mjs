import { z } from 'zod';

import { MAX_LISTED_MODELS } from './constants.mjs';
import { getJson } from './runtime-http.mjs';

const ollamaModel = z.object({
  name: z.string().min(1),
  size: z.number().nonnegative().optional(),
  details: z
    .object({
      parameter_size: z.string().optional(),
      quantization_level: z.string().optional(),
    })
    .optional(),
});

export const ollamaTags = z.object({
  models: z.array(ollamaModel).default([]),
});

// Only the browser checks the timestamp. Runtime detection ignores it.
export const ollamaBrowserTags = z.object({
  models: z
    .array(ollamaModel.extend({ modified_at: z.string().optional() }))
    .default([]),
});

/**
 * Ollama's size and quantization of a model, such as `30.5B Q4_K_M`.
 *
 * @param {{ parameter_size?: string, quantization_level?: string } | undefined}
 * details - The `details` of a `/api/tags` entry
 * @returns {string | undefined} The detail, or undefined when it has none
 */
export const ollamaDetail = details =>
  [details?.parameter_size, details?.quantization_level]
    .filter(Boolean)
    .join(' ') || undefined;

/**
 * Reads the capped Ollama model list using the caller's response schema.
 *
 * @template T
 * @param {string} url - Ollama's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @param {z.ZodType<{ models: T[] }>} schema - The tags response contract
 * @returns {Promise<T[]>} The models
 */
export const readOllamaTags = async (url, fetcher, schema) => {
  const { models } = await getJson(fetcher, `${url}/api/tags`, schema);

  return models.slice(0, MAX_LISTED_MODELS);
};
