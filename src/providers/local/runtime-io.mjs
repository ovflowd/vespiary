import { dirname, join } from 'node:path';

import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';
import { commandFailure } from '#core/process.mjs';
import { truncate } from '#core/text.mjs';
import { scrubText } from '#services/logs.mjs';

import {
  MAX_LISTED_MODELS,
  PULL_TIMEOUT_MS,
  REMOVE_TIMEOUT_MS,
  RUNTIME_PROBE_TIMEOUT_MS,
} from './constants.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/** @import { LocalRuntime } from '../types.d.ts' */
/** @import {InstalledModel,ModelPull,RuntimeModels} from './types.d.ts' */
/** The longest status and error a node reports, as the primary checks them. */
const MAX_STATUS_LENGTH = 200;
const MAX_ERROR_LENGTH = 2000;

/**
 * The end of an error, where a failed command says what went wrong; download
 * progress and tracebacks come before it.
 *
 * @param {unknown} error - What was thrown
 * @returns {string} At most the last `MAX_ERROR_LENGTH` characters
 */
export const errorText = error => {
  const message = scrubText(
    String(/** @type {Error} */ (error)?.message ?? error),
    Infinity
  );

  return message.length > MAX_ERROR_LENGTH
    ? `…${message.slice(-(MAX_ERROR_LENGTH - 1))}`
    : message;
};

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

const pullLine = z.object({
  status: z.string().optional(),
  error: z.string().optional(),
  digest: z.string().optional(),
  total: z.number().nonnegative().optional(),
  completed: z.number().nonnegative().optional(),
});

/**
 * GETs and checks a JSON document from a runtime.
 *
 * @template T
 * @param {typeof fetch} fetcher - The fetch implementation
 * @param {string} url - The URL
 * @param {z.ZodType<T>} schema - What the body must look like
 * @returns {Promise<T>} The body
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

/**
 * Applies one line of Ollama's pull progress: each layer has its own total,
 * so the pull's is their sum.
 *
 * @param {ModelPull} pull - The pull, updated in place
 * @param {Map<string, { total: number, completed: number }>} layers - The
 * layers so far
 * @param {z.output<typeof pullLine>} line - The line
 * @returns {void}
 */
const applyLine = (pull, layers, line) => {
  if (line.error) {
    throw unavailable(line.error);
  }

  if (line.status) {
    pull.status = truncate(scrubText(line.status), MAX_STATUS_LENGTH);
  }

  if (line.digest && line.total !== undefined) {
    layers.set(line.digest, {
      total: line.total,
      completed: line.completed ?? 0,
    });
  }

  const values = [...layers.values()];

  pull.totalBytes = values.reduce((sum, layer) => sum + layer.total, 0);
  pull.completedBytes = values.reduce((sum, layer) => sum + layer.completed, 0);
};

/**
 * Pulls an Ollama model, following its streamed progress.
 *
 * @param {string} url - Ollama's origin
 * @param {ModelPull} pull - The pull, updated as it goes
 * @param {{ fetcher: typeof fetch, signal: AbortSignal }} io - The fetch
 * implementation and what stops it
 * @returns {Promise<void>}
 */
export const pullOllama = async (url, pull, { fetcher, signal }) => {
  const response = await fetcher(`${url}/api/pull`, {
    redirect: 'error',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: pull.model, stream: true }),
    signal,
  });

  if (!response.ok || !response.body) {
    const text = await response.text();

    throw unavailable(`Ollama refused the pull: ${text || response.status}`);
  }

  const layers = new Map();
  let rest = '';

  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream()
  )) {
    const lines = `${rest}${chunk}`.split('\n');

    rest = lines.pop() ?? '';

    for (const text of lines.filter(line => line.trim())) {
      applyLine(pull, layers, pullLine.parse(JSON.parse(text)));
    }
  }

  if (rest.trim()) {
    applyLine(pull, layers, pullLine.parse(JSON.parse(rest)));
  }

  if (pull.status !== 'success') {
    throw unavailable(`the pull ended at "${pull.status}"`);
  }
};

/**
 * `mlx_lm.generate` beside the configured `mlx_lm.server`.
 *
 * @param {Record<string, any>} settings - `providers.mlx`
 * @returns {string} The command
 */
const mlxGenerate = settings => {
  const server = String(settings.command ?? LOCAL_RUNTIMES.mlx.command);

  return server.includes('/')
    ? join(dirname(server), 'mlx_lm.generate')
    : 'mlx_lm.generate';
};

/**
 * Downloads an MLX model the way `vespiary install runtime mlx` does: mlx-lm
 * has no pull command, so a one-token generation fetches it into the Hugging
 * Face cache.
 *
 * @param {Record<string, any>} settings - `providers.mlx`
 * @param {ModelPull} pull - The pull
 * @param {{ run: typeof import('#core/process.mjs').runCommand, signal: AbortSignal }} io - How commands
 * run and what stops it
 * @returns {Promise<void>}
 */
export const pullMlx = async (settings, pull, { run, signal }) => {
  pull.status = 'downloading from Hugging Face';

  const result = await run(
    mlxGenerate(settings),
    ['--model', pull.model, '--prompt', 'ok', '--max-tokens', '1'],
    { timeoutMs: PULL_TIMEOUT_MS, signal }
  );

  if (result.code !== 0) {
    throw unavailable(`mlx_lm.generate failed: ${commandFailure(result)}`);
  }

  pull.status = 'success';
};

/**
 * Removes an Ollama model. One that is not there was removed already, so a
 * call sent twice does not fail.
 *
 * @param {string} url - Ollama's origin
 * @param {string} model - The model
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<{ removed: boolean }>} Whether it was there
 */
export const removeOllama = async (url, model, fetcher) => {
  const response = await fetcher(`${url}/api/delete`, {
    redirect: 'error',
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(REMOVE_TIMEOUT_MS),
  });

  if (response.status === 404) {
    return { removed: false };
  }

  if (!response.ok) {
    const text = await response.text();

    throw unavailable(
      `Ollama refused to remove ${model}: ${scrubText(text) || response.status}`
    );
  }

  return { removed: true };
};
