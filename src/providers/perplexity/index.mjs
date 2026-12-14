import { detectVersion } from '../detect.mjs';
import { OPENCODE_PANE_HINTS } from '../opencode/constants.mjs';
import { opencodeCredentialEnv } from '../opencode/credentials.mjs';
import { buildOpencodePresetInvocation } from '../opencode/invocation.mjs';
import { parseOpencodeLine } from '../opencode/parser.mjs';
import { copyPaneHints } from '../utils.mjs';
import {
  AGENT_CAPABILITIES,
  AGENT_MODEL_FIX,
  CREDENTIAL_MODEL,
  RESEARCH_ONLY_CAPABILITIES,
} from './constants.mjs';
import { perplexityCanUseTools, perplexityModel } from './models.mjs';

/**
 * @import {
 *   Capabilities,
 *   DetectOptions,
 *   DetectResult,
 *   InvocationBuilder,
 *   ProviderAdapter,
 *   ProviderSettings,
 *   RoleQuery,
 *   RunKind,
 * } from '../types.d.ts'
 */

/**
 * An invocation builder for one run kind, through OpenCode.
 *
 * @param {RunKind} kind - The kind of run the builder makes
 * @returns {InvocationBuilder} The builder
 */
const perplexityBuilder = kind => opts =>
  buildOpencodePresetInvocation(opts, {
    kind,
    model: perplexityModel(opts.model ?? opts.settings.model),
    parser: 'perplexity',
  });

/**
 * Why a model that cannot call tools cannot fill a role, or null for
 * read-only research jobs, which need no tools.
 *
 * @param {RoleQuery} query - The role asked for
 * @param {string | null} model - The OpenCode model id
 * @returns {string | null} Why the role is refused, or null
 */
const toollessRoleProblem = (query, model) => {
  const why = `Perplexity model ${model ?? '(none)'} cannot call tools`;
  if (query.role === 'orchestrator') {
    return `${why}, so it cannot orchestrate: ${AGENT_MODEL_FIX}, or another provider`;
  }

  if (query.role === 'review') {
    return `${why}, so it cannot read a worktree to review it: ${AGENT_MODEL_FIX}`;
  }

  if (query.jobMode !== 'ro') {
    return `${why}: it can only run read-only research jobs (mode ro); ${AGENT_MODEL_FIX} for coding`;
  }

  return null;
};

/**
 * The Perplexity adapter: research with Sonar, every role with an Agent API
 * model, both through OpenCode.
 *
 * @returns {ProviderAdapter} The adapter
 */
export const createPerplexityAdapter = () => ({
  id: 'perplexity',
  label: 'Perplexity',
  capabilities: AGENT_CAPABILITIES,
  /**
   * What the configured model can do.
   *
   * @param {ProviderSettings} settings - The `providers.perplexity` settings
   * @returns {Capabilities} A copy of the model's capabilities
   */
  capabilitiesFor: settings => ({
    ...(perplexityCanUseTools(perplexityModel(settings.model))
      ? AGENT_CAPABILITIES
      : RESEARCH_ONLY_CAPABILITIES),
  }),
  /**
   * Refuses roles the model cannot do without tools.
   *
   * @param {RoleQuery} query - The role and model asked for
   * @returns {string | null} Why the role is refused, or null
   */
  checkRole: query => {
    const model = perplexityModel(query.model ?? query.settings.model);

    return perplexityCanUseTools(model)
      ? null
      : toollessRoleProblem(query, model);
  },
  credentialEnv: ['PERPLEXITY_API_KEY'],
  /**
   * The Perplexity API key variable.
   *
   * @param {string} authKind - How the account authenticates
   * @param {string | null} secret - Its API key
   * @param {string | null} home - Unused
   * @returns {Record<string, string>} The key variable
   */
  credentialEnvFor: (authKind, secret, home) =>
    opencodeCredentialEnv(authKind, secret, home, CREDENTIAL_MODEL),
  instructionsFile: 'AGENTS.md',
  loginFiles: [],
  login: null,
  /**
   * Detects OpenCode, which runs Perplexity.
   *
   * @param {DetectOptions} opts - Command, settings and environment
   * @returns {Promise<DetectResult>} What was found
   */
  detect: opts =>
    detectVersion(
      opts.command ?? opts.allProviders?.opencode?.command ?? 'opencode',
      opts.env
    ),
  buildExec: perplexityBuilder('exec'),
  buildInteractive: perplexityBuilder('interactive'),
  buildHeadlessTurn: perplexityBuilder('headless'),
  parseOutputLine: parseOpencodeLine,
  paneHints: copyPaneHints(OPENCODE_PANE_HINTS),
});
