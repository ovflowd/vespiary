import { detectVersion } from '../detect.mjs';
import { copyPaneHints } from '../utils.mjs';
import {
  OPENCODE_CAPABILITIES,
  OPENCODE_PANE_HINTS,
  PROVIDER_KEY_ENV,
} from './constants.mjs';
import { opencodeCredentialEnv } from './credentials.mjs';
import { opencodeBuilder } from './invocation.mjs';
import { modelProvider } from './models.mjs';
import { parseOpencodeLine } from './parser.mjs';

/**
 * @import {
 *   DetectOptions,
 *   DetectResult,
 *   ProviderAdapter,
 *   RoleQuery,
 * } from '../types.d.ts'
 */

/**
 * The OpenCode adapter: any model provider OpenCode knows, written
 * `provider/model`.
 *
 * @returns {ProviderAdapter} The adapter
 */
export const createOpencodeAdapter = () => ({
  id: 'opencode',
  label: 'OpenCode',
  capabilities: OPENCODE_CAPABILITIES,
  /**
   * OpenCode can do everything in every configuration.
   *
   * @returns {typeof OPENCODE_CAPABILITIES} A copy of the full capability set
   */
  capabilitiesFor: () => ({ ...OPENCODE_CAPABILITIES }),
  /**
   * Refuses a model id without its provider, which OpenCode cannot resolve.
   *
   * @param {RoleQuery} query - The role and model asked for
   * @returns {string | null} Why the model is refused, or null
   */
  checkRole: query => {
    const model = query.model ?? null;
    if (model && !modelProvider(model)) {
      return `OpenCode models are written provider/model (for example anthropic/claude-sonnet-5), got "${model}"`;
    }

    return null;
  },
  credentialEnv: Object.values(PROVIDER_KEY_ENV),
  credentialEnvFor: opencodeCredentialEnv,
  instructionsFile: 'AGENTS.md',
  loginFiles: [],
  login: {
    args: ['auth', 'login'],
    note: 'OpenCode keeps one login per user, shared by every cli_login account',
    flows: [],
    unguided:
      'OpenCode signs in through its own provider picker, and keeps one login per OS user rather than per account: run the login command on the node yourself',
  },
  /**
   * Detects the CLI; OpenCode does not report its login state.
   *
   * @param {DetectOptions} opts - Command, settings and environment
   * @returns {Promise<DetectResult>} What was found
   */
  detect: opts =>
    detectVersion(
      opts.command ?? opts.settings?.command ?? 'opencode',
      opts.env
    ),
  buildExec: opencodeBuilder('exec'),
  buildInteractive: opencodeBuilder('interactive'),
  buildHeadlessTurn: opencodeBuilder('headless'),
  parseOutputLine: parseOpencodeLine,
  paneHints: copyPaneHints(OPENCODE_PANE_HINTS),
});
