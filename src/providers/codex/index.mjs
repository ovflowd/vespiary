import { detectWithLogin } from '../detect.mjs';
import { copyPaneHints } from '../utils.mjs';
import {
  CODEX_CAPABILITIES,
  CODEX_CREDENTIAL_ENV,
  CODEX_PANE_HINTS,
} from './constants.mjs';
import {
  buildCodexExec,
  buildCodexHeadlessTurn,
  buildCodexInteractive,
  codexCanCommit,
  codexCredentialEnv,
} from './invocation.mjs';
import { parseCodexLine } from './parser.mjs';

/**
 * @import {
 *   DetectOptions,
 *   DetectResult,
 *   ProviderAdapter,
 * } from '../types.d.ts'
 */

/**
 * The OpenAI Codex adapter: every role, inside Codex's own sandbox.
 *
 * @returns {ProviderAdapter} The adapter
 */
export const createCodexAdapter = () => ({
  id: 'codex',
  label: 'OpenAI Codex',
  capabilities: CODEX_CAPABILITIES,
  /**
   * Codex can do everything in every configuration.
   *
   * @returns {typeof CODEX_CAPABILITIES} The full capability set
   */
  capabilitiesFor: () => CODEX_CAPABILITIES,
  /**
   * Codex fills every role.
   *
   * @returns {null} No problem
   */
  checkRole: () => null,
  credentialEnv: [...CODEX_CREDENTIAL_ENV],
  credentialEnvFor: codexCredentialEnv,
  instructionsFile: 'AGENTS.md',
  loginFiles: ['auth.json'],
  login: {
    args: ['login'],
    note: 'without a browser on this machine, add --device-auth',
  },
  /**
   * Detects the CLI and asks `codex login status` whether it is signed in.
   *
   * @param {DetectOptions} opts - Command, settings and environment
   * @returns {Promise<DetectResult>} What was found
   */
  detect: opts =>
    detectWithLogin(
      { fallback: 'codex', statusArgs: ['login', 'status'] },
      opts
    ),
  buildExec: buildCodexExec,
  canCommit: codexCanCommit,
  buildInteractive: buildCodexInteractive,
  buildHeadlessTurn: buildCodexHeadlessTurn,
  parseOutputLine: parseCodexLine,
  paneHints: copyPaneHints(CODEX_PANE_HINTS),
});
