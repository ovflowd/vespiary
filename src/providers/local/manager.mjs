import { conflict, invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import { FINISHED_PULLS_KEPT, PULL_TIMEOUT_MS } from './constants.mjs';
import { runtimeSupported } from './detect.mjs';
import { runtimeModels } from './installed-models.mjs';
import { localFetch, serverOf } from './local-fetch.mjs';
import { pullMlx } from './mlx-pull.mjs';
import { removeOllama } from './model-removal.mjs';
import { pullOllama } from './ollama-pull.mjs';
import { errorText } from './runtime-http.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { LocalRuntimeId } from '../types.d.ts' */
/**
 * @import {
 *   ModelManager,
 *   ModelManagerDeps,
 *   ModelPull,
 *   NodeModels,
 * } from './types.d.ts'
 */

/** Pulls a node runs at once: each fills the disk and the link. */
const MAX_RUNNING_PULLS = 2;

/**
 * @typedef {object} ManagerState
 * @property {ModelManagerDeps} deps - What the manager was given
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
 * @returns {Promise<{ settings: Record<string, any>, url: string, fetcher: typeof fetch }>} Its
 * settings, its server's origin and how to reach it
 */
const runtimeOf = async (state, id) => {
  const providers = await state.deps.providers();
  const settings = providers[id] ?? {};
  const server = serverOf(LOCAL_RUNTIMES[id], settings);

  return {
    settings,
    url: server.url,
    fetcher: state.deps.fetch ?? localFetch(server),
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
 * @param {Parameters<ModelManager["pull"]>[0]["finished"]} finished - Completion recorder
 * @returns {Promise<void>}
 */
const follow = async (state, pull, finished) => {
  const signal = AbortSignal.any([
    state.stopping.signal,
    AbortSignal.timeout(PULL_TIMEOUT_MS),
  ]);

  try {
    const { settings, url, fetcher } = await runtimeOf(state, pull.runtime);

    if (pull.runtime === 'ollama') {
      await pullOllama(url, pull, { fetcher, signal });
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
  await finished?.(pull);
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
    const { url, fetcher } = await runtimeOf(state, runtime.id);
    const models = await runtimeModels(runtime, {
      url,
      supported: runtimeSupported(runtime, state.host),
      fetcher,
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
 * @param {Parameters<ModelManager["pull"]>[0]} request - What to pull
 * @returns {ModelPull} The pull as it starts
 * @throws {VespiaryError} `E_INVALID` where the runtime cannot run,
 * `E_CONFLICT` while too many pulls run
 */
const startPull = (state, { runtime, model, finished }) => {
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
  void follow(state, pull, finished);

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

  const { url, fetcher } = await runtimeOf(state, runtime);
  const result = await removeOllama(url, model, fetcher);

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
     * @param {Parameters<ModelManager["pull"]>[0]} request - What to pull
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
