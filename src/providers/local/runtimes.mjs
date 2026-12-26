import { z } from 'zod';

import {
  MAX_LISTED_MODELS,
  MLX_DEFAULT_URL,
  MLX_PLATFORMS,
  OLLAMA_DEFAULT_URL,
} from './constants.mjs';
import { ollamaDetail, ollamaTags, readOllamaTags } from './ollama-tags.mjs';
import { getJson } from './runtime-http.mjs';

/** @import { LocalModel, LocalRuntime } from '../types.d.ts' */

const ollamaVersion = z.object({ version: z.string().min(1) });

const openaiModels = z.object({
  data: z.array(z.object({ id: z.string().min(1) })).default([]),
});

/**
 * Lists the models Ollama has pulled (`GET /api/tags`).
 *
 * @param {string} url - Ollama's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<LocalModel[]>} The models, by name
 */
const listOllamaModels = async (url, fetcher) => {
  const models = await readOllamaTags(url, fetcher, ollamaTags);

  return models.map(model => {
    const detail = ollamaDetail(model.details);

    return {
      name: model.name,
      ...(model.size === undefined ? {} : { size: model.size }),
      ...(detail ? { detail } : {}),
    };
  });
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
