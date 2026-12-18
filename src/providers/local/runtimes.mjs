import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';

import {
  MAX_LISTED_MODELS,
  MLX_DEFAULT_URL,
  MLX_PLATFORMS,
  OLLAMA_DEFAULT_URL,
  RUNTIME_PROBE_TIMEOUT_MS,
} from './constants.mjs';

/** @import { LocalModel, LocalRuntime } from '../types.d.ts' */

const ollamaTags = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        size: z.number().nonnegative().optional(),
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

const ollamaVersion = z.object({ version: z.string().min(1) });

const openaiModels = z.object({
  data: z.array(z.object({ id: z.string().min(1) })).default([]),
});

/**
 * GETs a JSON document from a local runtime and validates it, since the
 * answer comes from whatever listens on that port.
 *
 * @template T
 * @param {typeof fetch} fetcher - The fetch implementation
 * @param {string} url - The full URL
 * @param {z.ZodType<T>} schema - What the body must look like
 * @returns {Promise<T>} The parsed body
 * @throws {Error} When the server does not answer, fails or sends junk
 */
const getJson = async (fetcher, url, schema) => {
  const response = await fetcher(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(RUNTIME_PROBE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw unavailable(`${url}: HTTP ${response.status}`);
  }

  const body = await response.json();

  return schema.parse(body);
};

/**
 * Ollama's size and quantization of a model, such as `30.5B Q4_K_M`.
 *
 * @param {{ parameter_size?: string, quantization_level?: string } | undefined}
 * details - The `details` of a `/api/tags` entry
 * @returns {string | undefined} The detail, or undefined when it has none
 */
const ollamaDetail = details =>
  [details?.parameter_size, details?.quantization_level]
    .filter(Boolean)
    .join(' ') || undefined;

/**
 * Lists the models Ollama has pulled (`GET /api/tags`).
 *
 * @param {string} url - Ollama's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<LocalModel[]>} The models, by name
 */
const listOllamaModels = async (url, fetcher) => {
  const body = await getJson(fetcher, `${url}/api/tags`, ollamaTags);

  return body.models.slice(0, MAX_LISTED_MODELS).map(model => ({
    name: model.name,
    ...(model.size === undefined ? {} : { size: model.size }),
    ...(ollamaDetail(model.details)
      ? { detail: ollamaDetail(model.details) }
      : {}),
  }));
};

/**
 * Ollama's server version (`GET /api/version`).
 *
 * @param {string} url - Ollama's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<string | undefined>} The version
 */
const ollamaServerVersion = async (url, fetcher) => {
  const body = await getJson(fetcher, `${url}/api/version`, ollamaVersion);

  return body.version;
};

/**
 * Lists the models `mlx_lm.server` can serve (`GET /v1/models`: the MLX
 * models in the Hugging Face cache).
 *
 * @param {string} url - The server's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<LocalModel[]>} The models, by id
 */
const listMlxModels = async (url, fetcher) => {
  const body = await getJson(fetcher, `${url}/v1/models`, openaiModels);

  return body.data
    .slice(0, MAX_LISTED_MODELS)
    .map(model => ({ name: model.id }));
};

/**
 * `mlx_lm.server` reports no version over HTTP.
 *
 * @returns {Promise<undefined>} Nothing
 */
const noServerVersion = async () => undefined;

/**
 * The local runtimes Vespiary drives. Ollama runs on Linux, macOS and
 * Windows; MLX (`mlx-lm`) only on Apple silicon.
 *
 * @type {Readonly<Record<'ollama' | 'mlx', LocalRuntime>>}
 */
export const LOCAL_RUNTIMES = Object.freeze({
  ollama: {
    id: 'ollama',
    label: 'Ollama',
    command: 'ollama',
    defaultUrl: OLLAMA_DEFAULT_URL,
    probeArgs: ['--version'],
    probeVersion: true,
    opencodeProvider: 'ollama',
    platforms: null,
    listModels: listOllamaModels,
    serverVersion: ollamaServerVersion,
    installHint: 'vespiary install runtime ollama',
  },
  mlx: {
    id: 'mlx',
    label: 'MLX',
    command: 'mlx_lm.server',
    defaultUrl: MLX_DEFAULT_URL,
    probeArgs: ['--help'],
    probeVersion: false,
    opencodeProvider: 'mlx',
    platforms: [...MLX_PLATFORMS],
    listModels: listMlxModels,
    serverVersion: noServerVersion,
    installHint: 'vespiary install runtime mlx',
  },
});
