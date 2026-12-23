import { hasErrorCode } from '#core/errors.mjs';

import { detectVersion } from '../detect.mjs';
import { localFetch, serverOf } from './local-fetch.mjs';
import { localModelName } from './models.mjs';

/**
 * @import {
 *   DetectOptions,
 *   DetectResult,
 *   LocalDetectDeps,
 *   LocalModel,
 *   LocalRuntime,
 *   LocalRuntimeStatus,
 *   ProviderSettings,
 * } from '../types.d.ts'
 */

/**
 * Whether this platform can run the runtime at all.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {{ platform: string, arch: string }} host - This node's platform
 * @returns {boolean} True when it can
 */
export const runtimeSupported = (runtime, { platform, arch }) =>
  runtime.platforms === null ||
  runtime.platforms.includes(`${platform}-${arch}`);

/**
 * What the runtime's server says: its models and version, or that nothing
 * answers. A server that is down is a state, not an error.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {string} url - The server's origin
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<{ running: boolean, models: LocalModel[], version?: string, refused?: string }>}
 * What the server reported
 */
const probeServer = async (runtime, url, fetcher) => {
  let models;
  try {
    models = await runtime.listModels(url, fetcher);
  } catch (error) {
    return {
      running: false,
      models: [],
      ...(hasErrorCode(error, 'E_CONFLICT') && {
        refused: /** @type {Error} */ (error).message,
      }),
    };
  }

  let version;
  try {
    version = await runtime.serverVersion(url, fetcher);
  } catch {
    version = undefined;
  }

  return { running: true, models, ...(version ? { version } : {}) };
};

/**
 * One line on the runtime for the status detail.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {LocalRuntimeStatus} local - Its status
 * @returns {string} The line
 */
const runtimeLine = (runtime, local) => {
  if (local.refused) {
    return local.refused;
  }

  if (!local.installed) {
    return `${runtime.label} not found: ${runtime.installHint}`;
  }

  if (!local.running) {
    return `${runtime.label} is not running at ${local.url}`;
  }

  const count = `${local.models.length} model${local.models.length === 1 ? '' : 's'}`;
  const pulled =
    local.modelPulled === false ? ', the configured model is missing' : '';

  return `${runtime.label} at ${local.url}, ${count}${pulled}`;
};

/**
 * The runtime's status from its CLI probe and its server's answer.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {{ base: LocalRuntimeStatus, cli: DetectResult, model: string | null }}
 * input - The status so far, the CLI probe and the configured model
 * @param {Awaited<ReturnType<typeof probeServer>>} server - What the server
 * said
 * @returns {LocalRuntimeStatus} The status
 */
const runtimeStatus = (runtime, { base, cli, model }, server) => {
  const version =
    server.version ?? (runtime.probeVersion ? cli.version : undefined);
  const modelPulled =
    model && server.running
      ? server.models.some(entry => entry.name === model)
      : null;

  return {
    ...base,
    installed: cli.installed || server.running,
    running: server.running,
    models: server.models,
    modelPulled,
    ...(server.refused ? { refused: server.refused } : {}),
    ...(version ? { version } : {}),
  };
};

/**
 * The status of a platform the runtime does not run on.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {LocalRuntimeStatus} base - The status so far
 * @param {{ platform: string, arch: string }} host - This node's platform
 * @returns {DetectResult} Not installed, saying why
 */
const unsupported = (runtime, base, host) => ({
  installed: false,
  detail: `${runtime.label} runs only on ${runtime.platforms?.join(', ')}, not ${host.platform}-${host.arch}`,
  local: base,
});

/**
 * One result from the runtime and OpenCode: installed when both are.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {LocalRuntimeStatus} local - The runtime's status
 * @param {DetectResult} opencode - OpenCode's detection
 * @returns {DetectResult} The provider's detection
 */
const combine = (runtime, local, opencode) => {
  const lines = [runtimeLine(runtime, local)];
  if (!opencode.installed) {
    lines.push(
      'OpenCode, which runs it, is missing: vespiary install agents opencode'
    );
  }

  return {
    installed: local.installed && opencode.installed,
    ...(opencode.version ? { version: opencode.version } : {}),
    ...(opencode.errorCode ? { errorCode: opencode.errorCode } : {}),
    detail: lines.join('; '),
    local,
  };
};

/**
 * The status before anything is probed: whether the platform can run it.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {ProviderSettings} settings - The provider's settings
 * @param {{ platform: string, arch: string }} host - This node's platform
 * @returns {LocalRuntimeStatus} Nothing found yet
 */
const initialStatus = (runtime, settings, host) => ({
  runtime: runtime.id,
  url: serverOf(runtime, settings).url,
  supported: runtimeSupported(runtime, host),
  installed: false,
  running: false,
  models: [],
  modelPulled: null,
});

/**
 * Detects a local runtime and OpenCode, which drives it. The result's
 * `version` is OpenCode's, since the invocation depends on it; the
 * runtime's own status is under `local`. The login state stays unknown:
 * there is nothing to log in to.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {DetectOptions} opts - Settings and environment
 * @param {LocalDetectDeps} [deps] - Fetch and platform, for tests
 * @returns {Promise<DetectResult>} What was found
 */
export const detectLocal = async (runtime, opts, deps = {}) => {
  const settings = opts.settings ?? {};
  const host = {
    platform: deps.platform ?? process.platform,
    arch: deps.arch ?? process.arch,
  };
  const base = initialStatus(runtime, settings, host);
  if (!base.supported) {
    return unsupported(runtime, base, host);
  }

  const opencode = await detectVersion(
    opts.allProviders?.opencode?.command ?? 'opencode',
    opts.env
  );
  const cli = await detectVersion(
    opts.command ?? settings.command ?? runtime.command,
    opts.env,
    runtime.probeArgs
  );
  const fetcher = deps.fetch ?? localFetch(serverOf(runtime, settings));
  const server = await probeServer(runtime, base.url, fetcher);
  const model = localModelName(runtime, settings.model);
  const local = runtimeStatus(runtime, { base, cli, model }, server);

  return combine(runtime, local, opencode);
};
