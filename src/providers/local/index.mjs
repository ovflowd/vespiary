import { OPENCODE_PANE_HINTS } from '../opencode/constants.mjs';
import { buildOpencodePresetInvocation } from '../opencode/invocation.mjs';
import { copyPaneHints } from '../utils.mjs';
import { LOCAL_CAPABILITIES } from './constants.mjs';
import { detectLocal, runtimeSupported } from './detect.mjs';
import {
  localModelName,
  localOpencodeModel,
  localProviderConfig,
} from './models.mjs';
import { parseLocalLine } from './parser.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/**
 * @import {
 *   DetectOptions,
 *   DetectResult,
 *   InvocationBuilder,
 *   LocalDetectDeps,
 *   LocalRuntime,
 *   ProviderAdapter,
 *   RoleQuery,
 *   RunKind,
 * } from '../types.d.ts'
 */

/**
 * An invocation builder for one run kind: OpenCode, pointed at the runtime's
 * server through its inline config.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {RunKind} kind - The kind of run the builder makes
 * @returns {InvocationBuilder} The builder
 */
const localBuilder = (runtime, kind) => opts => {
  const model = opts.model ?? opts.settings.model ?? null;

  const target =
    opts.settings.protocol === 'openai'
      ? { ...runtime, opencodeProvider: 'local', label: 'OpenAI compatible' }
      : runtime;
  return buildOpencodePresetInvocation(opts, {
    kind,
    model: localOpencodeModel(target, localModelName(runtime, model)),
    parser: runtime.id,
    config: localProviderConfig(target, {
      url: opts.settings.url ?? runtime.defaultUrl,
      model: localModelName(runtime, model),
      version: opts.detected?.version,
    }),
  });
};

/**
 * Why a role cannot run: no model to run, or a platform the runtime does not
 * support. A server that is down is not refused here, since it may be up by
 * the next attempt; the run then fails as retryable. Without detection only
 * the orchestrator is checked against this node's platform, since it runs
 * here, while swarm jobs may go to another node that can run them.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {RoleQuery} query - The role and model asked for
 * @param {{ platform: string, arch: string }} host - This node's platform
 * @returns {string | null} Why the role is refused, or null
 */
const localRoleProblem = (runtime, query, host) => {
  if (query.detected?.local && !query.detected.local.supported) {
    return query.detected.detail ?? `${runtime.label} cannot run on this node`;
  }

  if (
    !query.detected?.local &&
    query.role === 'orchestrator' &&
    !runtimeSupported(runtime, host)
  ) {
    return `${runtime.label} runs only on ${runtime.platforms?.join(', ')}, not ${host.platform}-${host.arch}, where the orchestrator runs`;
  }

  if (!(query.model ?? query.settings.model)) {
    return `${runtime.label} needs a model: set providers.${runtime.id}.model or use ${runtime.id}:<model>`;
  }

  return toolProblem(runtime, query);
};

/**
 * @param {LocalRuntime} runtime - Server
 * @param {RoleQuery} query - Actual role and model
 */
function toolProblem(runtime, query) {
  const local = query.detected?.local;
  if (local) {
    const name = localModelName(runtime, query.model ?? query.settings.model);
    const entry = local.models.find(item => item.name === name);
    if (!local.running || !entry) {
      return `${runtime.label} model unavailable. Start the server and load ${name}`;
    }
    if (
      entry.toolProblem !== null &&
      !(query.role === 'swarm' && query.jobMode === 'ro')
    ) {
      return `${name} is research only — ${entry.toolProblem ?? 'refresh to probe tool calling'}`;
    }
  }
  return null;
}

/**
 * The adapter of a model runtime on the node itself, run through OpenCode.
 *
 * @param {LocalRuntime} runtime - The runtime
 * @param {LocalDetectDeps} [deps] - Fetch and platform, for tests
 * @returns {ProviderAdapter} The adapter
 */
const createLocalAdapter = (runtime, deps = {}) => ({
  id: runtime.id,
  label: `${runtime.label} (local)`,
  capabilities: LOCAL_CAPABILITIES,
  /**
   * Every role, through OpenCode, unless the platform cannot run it.
   *
   * @param {unknown} _settings - Unused: any model may be tried
   * @param {DetectResult | null} [detected] - What detection found
   * @returns {typeof LOCAL_CAPABILITIES} A copy of the capabilities
   */
  capabilitiesFor: (_settings, detected) =>
    detected?.local && !detected.local.supported
      ? { ...LOCAL_CAPABILITIES, orchestrator: false, swarm: false }
      : { ...LOCAL_CAPABILITIES },
  /**
   * Refuses a run without a model or on a platform the runtime lacks.
   *
   * @param {RoleQuery} query - The role and model asked for
   * @returns {string | null} Why the role is refused, or null
   */
  checkRole: query =>
    localRoleProblem(runtime, query, {
      platform: deps.platform ?? process.platform,
      arch: deps.arch ?? process.arch,
    }),
  credentialEnv: [],
  /**
   * A local runtime takes no credential.
   *
   * @returns {Record<string, string>} Nothing
   */
  credentialEnvFor: () => ({}),
  instructionsFile: 'AGENTS.md',
  loginFiles: [],
  login: null,
  /**
   * Detects the runtime, its server and models, and OpenCode.
   *
   * @param {DetectOptions} opts - Command, settings and environment
   * @returns {Promise<DetectResult>} What was found
   */
  detect: opts => detectLocal(runtime, opts, deps),
  buildExec: localBuilder(runtime, 'exec'),
  buildInteractive: localBuilder(runtime, 'interactive'),
  buildHeadlessTurn: localBuilder(runtime, 'headless'),
  parseOutputLine: parseLocalLine,
  paneHints: copyPaneHints(OPENCODE_PANE_HINTS),
});

/**
 * The Ollama adapter: Linux, macOS and Windows.
 *
 * @param {LocalDetectDeps} [deps] - Fetch and platform, for tests
 * @returns {ProviderAdapter} The adapter
 */
export const createOllamaAdapter = deps =>
  createLocalAdapter(LOCAL_RUNTIMES.ollama, deps);

/**
 * The MLX adapter: `mlx_lm.server` on Apple silicon macOS.
 *
 * @param {LocalDetectDeps} [deps] - Fetch and platform, for tests
 * @returns {ProviderAdapter} The adapter
 */
export const createMlxAdapter = deps =>
  createLocalAdapter(LOCAL_RUNTIMES.mlx, deps);
