import { isOpencodeV1 } from '../opencode/models.mjs';
import { OLLAMA_DEFAULT_URL, OPENAI_COMPATIBLE_PACKAGE } from './constants.mjs';

/** @import { LocalRuntime } from '../types.d.ts' */

/**
 * The runtime's own name of a model: `qwen3-coder:30b` for Ollama, a Hugging
 * Face repo for MLX. An id already written as OpenCode's
 * `<provider>/<model>` loses the prefix.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {string | null | undefined} model - The configured model
 * @returns {string | null} The model name, or null without a model
 */
export const localModelName = (runtime, model) => {
  if (!model) {
    return null;
  }

  const prefix = `${runtime.opencodeProvider}/`;

  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
};

/**
 * OpenCode's id of a local model: `ollama/qwen3-coder:30b`.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {string | null | undefined} model - The configured model
 * @returns {string | null} The OpenCode model id, or null without a model
 */
export const localOpencodeModel = (runtime, model) => {
  const name = localModelName(runtime, model);

  return name ? `${runtime.opencodeProvider}/${name}` : null;
};

/**
 * The model entry OpenCode needs to accept a model of a custom provider.
 *
 * @param {string | null} name - The runtime's model name
 * @returns {Record<string, { name: string, limit:{context:number,output:number} }>} One entry, or none
 */
const modelEntries = name =>
  name ? { [name]: { name, limit: { context: 32768, output: 4096 } } } : {};

/**
 * OpenCode 1 has no local providers of its own: each runtime is an
 * OpenAI-compatible provider at `<url>/v1`.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {string} url - The server's origin
 * @param {string | null} name - The runtime's model name
 * @returns {Record<string, any>} The `provider` config
 */
const v1Config = (runtime, url, name) => ({
  provider: {
    [runtime.opencodeProvider]: {
      npm: OPENAI_COMPATIBLE_PACKAGE,
      name: `${runtime.label} (local)`,
      options: { baseURL: `${url}/v1` },
      models: modelEntries(name),
    },
  },
});

/**
 * OpenCode 2 ships an Ollama provider that finds the pulled models (and
 * whether each can call tools) on its own at Ollama's default origin, so it
 * needs only a different origin. MLX is a custom OpenAI-compatible provider.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {string} url - The server's origin
 * @param {string | null} name - The runtime's model name
 * @returns {Record<string, any>} The `providers` config, or nothing
 */
const v2Config = (runtime, url, name) => {
  if (runtime.opencodeProvider === 'ollama') {
    return url === OLLAMA_DEFAULT_URL
      ? {}
      : { providers: { ollama: { settings: { baseURL: url } } } };
  }

  return {
    providers: {
      [runtime.opencodeProvider]: {
        name: `${runtime.label} (local)`,
        package: OPENAI_COMPATIBLE_PACKAGE,
        settings: { baseURL: `${url}/v1` },
        models: modelEntries(name),
      },
    },
  };
};

/**
 * The inline OpenCode config that points OpenCode at a local runtime.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {{ url: string, model: string | null, version?: string }} input - The
 * server's origin, the configured model and OpenCode's version
 * @returns {Record<string, any>} Config merged over the run's own
 */
export const localProviderConfig = (runtime, { url, model, version }) => {
  const name = localModelName(runtime, model);

  return isOpencodeV1(version)
    ? v1Config(runtime, url, name)
    : v2Config(runtime, url, name);
};
