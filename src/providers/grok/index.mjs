import { GROK_LOGIN_FLOWS } from '../login-flows.mjs';
import { OPENCODE_CAPABILITIES } from '../opencode/constants.mjs';
import { buildOpencodePresetInvocation } from '../opencode/invocation.mjs';
import { GROK_STORED_LOGIN } from '../stored-logins.mjs';
import { grokBackend, grokOpencodeModel } from './backend.mjs';
import { buildGrokCli, grokCredentialEnv } from './cli.mjs';
import {
  GROK_CLI_CAPABILITIES,
  GROK_CREDENTIAL_ENV,
  GROK_PANE_HINTS,
} from './constants.mjs';
import { detectGrok } from './detect.mjs';
import { grokConfigurationError, parseGrokLine } from './parser.mjs';

/**
 * @import {
 *   BuildOptions,
 *   Capabilities,
 *   DetectResult,
 *   Invocation,
 *   InvocationBuilder,
 *   ProviderAdapter,
 *   ProviderSettings,
 *   RoleQuery,
 *   RunKind,
 * } from '../types.d.ts'
 */

/**
 * Grok through OpenCode, which needs an explicit model.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {RunKind} kind - The kind of run
 * @returns {Invocation} The OpenCode invocation
 */
const buildViaOpencode = (opts, kind) => {
  const model = grokOpencodeModel(opts.model ?? opts.settings.model);
  if (!model) {
    throw new TypeError(
      'Grok through OpenCode needs a model: set providers.grok.model (e.g. grok-4.7)'
    );
  }

  return buildOpencodePresetInvocation(opts, { kind, model, parser: 'grok' });
};

/**
 * An invocation builder for one run kind, on whichever backend the settings
 * and detection pick.
 *
 * @param {RunKind} kind - The kind of run the builder makes
 * @returns {InvocationBuilder} The builder
 */
const grokBuilder = kind => opts =>
  grokBackend(opts.settings, opts.detected) === 'cli'
    ? buildGrokCli(opts, kind)
    : buildViaOpencode(opts, kind);

/**
 * The Grok adapter: Grok Build when it is installed, else Grok models through
 * OpenCode.
 *
 * @returns {ProviderAdapter} The adapter
 */
export const createGrokAdapter = () => ({
  id: 'grok',
  label: 'Grok',
  capabilities: GROK_CLI_CAPABILITIES,
  /**
   * Grok Build's capabilities, or OpenCode's when Grok runs through it.
   *
   * @param {ProviderSettings} settings - The `providers.grok` settings
   * @param {DetectResult | null} [detected] - What detection found
   * @returns {Capabilities} A copy of the backend's capabilities
   */
  capabilitiesFor: (settings, detected) =>
    grokBackend(settings, detected) === 'cli'
      ? { ...GROK_CLI_CAPABILITIES }
      : { ...OPENCODE_CAPABILITIES },
  /**
   * Refuses Grok through OpenCode without a model, resolving `via: auto` from
   * detection the way the run will.
   *
   * @param {RoleQuery} query - The role and model asked for
   * @returns {string | null} Why the role is refused, or null
   */
  checkRole: query => {
    if (
      grokBackend(query.settings, query.detected) === 'opencode' &&
      !(query.model ?? query.settings.model)
    ) {
      return 'Grok through OpenCode needs a model: set providers.grok.model (for example grok-4.7)';
    }

    return null;
  },
  credentialEnv: [...GROK_CREDENTIAL_ENV],
  credentialEnvFor: grokCredentialEnv,
  instructionsFile: 'AGENTS.md',
  loginFiles: ['auth.json'],
  storedLogin: GROK_STORED_LOGIN,
  login: {
    args: ['login', '--device-auth'],
    note: "needs xAI's Grok CLI (providers.grok.via cli or auto)",
    flows: [...GROK_LOGIN_FLOWS],
  },
  detect: detectGrok,
  buildExec: grokBuilder('exec'),
  buildInteractive: grokBuilder('interactive'),
  buildHeadlessTurn: grokBuilder('headless'),
  parseOutputLine: parseGrokLine,
  configurationError: grokConfigurationError,
  paneHints: GROK_PANE_HINTS,
});
