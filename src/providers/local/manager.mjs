import { dirname, join } from 'node:path';

import { z } from 'zod';

import { conflict, invalid, unavailable } from '#core/errors.mjs';
import { commandFailure, runCommand } from '#core/process.mjs';
import { truncate } from '#core/text.mjs';
import { scrubText } from '#services/logs.mjs';

import {
  FINISHED_PULLS_KEPT,
  MAX_LISTED_MODELS,
  PULL_TIMEOUT_MS,
  REMOVE_TIMEOUT_MS,
  RUNTIME_PROBE_TIMEOUT_MS,
} from './constants.mjs';
import { runtimeSupported } from './detect.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { LocalRuntime, LocalRuntimeId } from '../types.d.ts' */
/**
 * @import {
 *   InstalledModel,
 *   ModelManager,
 *   ModelManagerDeps,
 *   ModelPull,
 *   NodeModels,
 *   RuntimeModels,
 * } from './types.d.ts'
 */

/** Pulls a node runs at once: each fills the disk and the link. */
const MAX_RUNNING_PULLS = 2;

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
const errorText = error => {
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
const runtimeModels = async (runtime, { url, supported, fetcher }) => {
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
const pullOllama = async (url, pull, { fetcher, signal }) => {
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
 * @param {{ run: typeof runCommand, signal: AbortSignal }} io - How commands
 * run and what stops it
 * @returns {Promise<void>}
 */
const pullMlx = async (settings, pull, { run, signal }) => {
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
const removeOllama = async (url, model, fetcher) => {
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

/**
 * @typedef {object} ManagerState
 * @property {ModelManagerDeps} deps - What the manager was given
 * @property {typeof fetch} fetcher - The fetch implementation
 * @property {typeof runCommand} run - How commands run
 * @property {{ platform: string, arch: string }} host - This node's platform
 * @property {Map<string, ModelPull>} pulls - Running and recent pulls, by
 * `<runtime>:<model>`
 * @property {AbortController} stopping - Aborted when the daemon stops
 */

/**
 * A runtime's settings and server.
 *
 * @param {ManagerState} state - The manager
 * @param {LocalRuntimeId} id - The runtime
 * @returns {Promise<{ settings: Record<string, any>, url: string }>} Its
 * settings and its server's origin
 */
const runtimeOf = async (state, id) => {
  const providers = await state.deps.providers();
  const settings = providers[id] ?? {};

  return {
    settings,
    url: String(settings.url ?? LOCAL_RUNTIMES[id].defaultUrl),
  };
};

/**
 * Forgets the oldest finished pulls beyond the ones kept.
 *
 * @param {Map<string, ModelPull>} pulls - The pulls
 * @returns {void}
 */
const trim = pulls => {
  const finished = [...pulls.entries()].filter(
    ([, pull]) => pull.state !== 'running'
  );

  for (const [key] of finished.slice(0, -FINISHED_PULLS_KEPT)) {
    pulls.delete(key);
  }
};

/**
 * Runs a pull to its end, recording how it went.
 *
 * @param {ManagerState} state - The manager
 * @param {ModelPull} pull - The pull, updated in place
 * @returns {Promise<void>}
 */
const follow = async (state, pull) => {
  const signal = AbortSignal.any([
    state.stopping.signal,
    AbortSignal.timeout(PULL_TIMEOUT_MS),
  ]);

  try {
    const { settings, url } = await runtimeOf(state, pull.runtime);

    if (pull.runtime === 'ollama') {
      await pullOllama(url, pull, { fetcher: state.fetcher, signal });
    } else {
      await pullMlx(settings, pull, { run: state.run, signal });
    }

    pull.state = 'done';
    state.deps.onChange?.(pull.runtime);
  } catch (error) {
    pull.state = 'failed';
    pull.error = errorText(error);
  }

  pull.finishedAt = state.deps.clock.now();
  trim(state.pulls);
};

/**
 * Every runtime's models on this node, and the pulls.
 *
 * @param {ManagerState} state - The manager
 * @returns {Promise<NodeModels>} What the node has
 */
const listModels = async state => {
  const runtimes = [];

  for (const runtime of Object.values(LOCAL_RUNTIMES)) {
    const { url } = await runtimeOf(state, runtime.id);
    const models = await runtimeModels(runtime, {
      url,
      supported: runtimeSupported(runtime, state.host),
      fetcher: state.fetcher,
    });

    runtimes.push(models);
  }

  const pulls = [...state.pulls.values()].map(pull => ({ ...pull }));

  return { runtimes, pulls };
};

/**
 * Starts a pull in the background, or answers with the one running.
 *
 * @param {ManagerState} state - The manager
 * @param {{ runtime: LocalRuntimeId, model: string }} request - What to pull
 * @returns {ModelPull} The pull as it starts
 * @throws {VespiaryError} `E_INVALID` where the runtime cannot run,
 * `E_CONFLICT` while too many pulls run
 */
const startPull = (state, { runtime, model }) => {
  const { label } = LOCAL_RUNTIMES[runtime];

  if (!runtimeSupported(LOCAL_RUNTIMES[runtime], state.host)) {
    throw invalid(
      `${label} does not run on ${state.host.platform}-${state.host.arch}`
    );
  }

  const key = `${runtime}:${model}`;
  const known = state.pulls.get(key);

  if (known?.state === 'running') {
    return { ...known };
  }

  const running = [...state.pulls.values()].filter(
    pull => pull.state === 'running'
  ).length;

  if (running >= MAX_RUNNING_PULLS) {
    throw conflict(
      `${running} pulls are running on this node: wait for one to finish`
    );
  }

  /** @type {ModelPull} */
  const pull = {
    runtime,
    model,
    state: 'running',
    status: 'starting',
    completedBytes: 0,
    totalBytes: 0,
    startedAt: state.deps.clock.now(),
    finishedAt: null,
    error: null,
  };

  state.pulls.delete(key);
  state.pulls.set(key, pull);
  void follow(state, pull);

  return { ...pull };
};

/**
 * Removes a model. mlx-lm has no way to, so MLX gets the command instead.
 *
 * @param {ManagerState} state - The manager
 * @param {{ runtime: LocalRuntimeId, model: string }} request - What to remove
 * @returns {Promise<{ removed: boolean }>} Whether it was there
 */
const removeModel = async (state, { runtime, model }) => {
  if (runtime === 'mlx') {
    throw invalid(
      `mlx-lm cannot remove a model: delete ${model} from the Hugging Face cache on the node, for example with huggingface-cli delete-cache`
    );
  }

  const { url } = await runtimeOf(state, runtime);
  const result = await removeOllama(url, model, state.fetcher);

  state.deps.onChange?.(runtime);

  return result;
};

/**
 * Lists, pulls and removes the local runtimes' models on this node. Pulls
 * run in the background; `list` shows them with their progress until a
 * while after they end.
 *
 * @param {ModelManagerDeps} deps - Settings, fetch, clock and platform
 * @returns {ModelManager} The manager
 */
export const createModelManager = deps => {
  /** @type {ManagerState} */
  const state = {
    deps,
    fetcher: deps.fetch ?? fetch,
    run: deps.run ?? runCommand,
    host: {
      platform: deps.platform ?? process.platform,
      arch: deps.arch ?? process.arch,
    },
    pulls: new Map(),
    stopping: new AbortController(),
  };

  return {
    /**
     * Every runtime's models on this node, and the pulls.
     *
     * @returns {Promise<NodeModels>} What the node has
     */
    list() {
      return listModels(state);
    },

    /**
     * Starts a pull, or answers with the one running.
     *
     * @param {{ runtime: LocalRuntimeId, model: string }} request - What to
     * pull
     * @returns {Promise<ModelPull>} The pull as it starts
     */
    async pull(request) {
      return startPull(state, request);
    },

    /**
     * Removes a model.
     *
     * @param {{ runtime: LocalRuntimeId, model: string }} request - What to
     * remove
     * @returns {Promise<{ removed: boolean }>} Whether it was there
     */
    remove(request) {
      return removeModel(state, request);
    },

    /** Stops the running pulls. */
    stop() {
      state.stopping.abort();
    },
  };
};
