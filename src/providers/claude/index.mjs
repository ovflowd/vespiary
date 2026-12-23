import { detectWithLogin } from '../detect.mjs';
import { CLAUDE_LOGIN_FLOWS } from '../login-flows.mjs';
import { CLAUDE_STORED_LOGIN } from '../stored-logins.mjs';
import { copyPaneHints } from '../utils.mjs';
import {
  CLAUDE_CAPABILITIES,
  CLAUDE_CREDENTIAL_ENV,
  CLAUDE_PANE_HINTS,
} from './constants.mjs';
import {
  buildClaudeExec,
  buildClaudeHeadlessTurn,
  buildClaudeInteractive,
  claudeCredentialEnv,
} from './invocation.mjs';
import { seedClaudeInteractive } from './onboarding.mjs';
import { parseClaudeLine } from './parser.mjs';
import { readStatusLineWindows } from './status-line.mjs';

/**
 * @import {
 *   DetectOptions,
 *   DetectResult,
 *   ProviderAdapter,
 * } from '../types.d.ts'
 */

/**
 * The Claude Code adapter: every role, the gate as a PreToolUse hook, and a
 * session whose results report its running total.
 *
 * @returns {ProviderAdapter} The adapter
 */
export const createClaudeAdapter = () => ({
  id: 'claude',
  label: 'Claude Code',
  capabilities: CLAUDE_CAPABILITIES,
  /**
   * Claude Code can do everything in every configuration.
   *
   * @returns {typeof CLAUDE_CAPABILITIES} The full capability set
   */
  capabilitiesFor: () => CLAUDE_CAPABILITIES,
  /**
   * Claude Code fills every role.
   *
   * @returns {null} No problem
   */
  checkRole: () => null,
  credentialEnv: [...CLAUDE_CREDENTIAL_ENV],
  credentialEnvFor: claudeCredentialEnv,
  instructionsFile: 'CLAUDE.md',
  sessionUsage: true,
  loginFiles: ['.credentials.json'],
  storedLogin: CLAUDE_STORED_LOGIN,
  login: {
    args: ['auth', 'login'],
    note: 'without a browser on this machine, open the printed URL elsewhere; add --console for API billing',
    flows: [...CLAUDE_LOGIN_FLOWS],
  },
  /**
   * Detects the CLI and asks `claude auth status` whether it is signed in.
   *
   * @param {DetectOptions} opts - Command, settings and environment
   * @returns {Promise<DetectResult>} What was found
   */
  detect: opts =>
    detectWithLogin(
      { fallback: 'claude', statusArgs: ['auth', 'status'] },
      opts
    ),
  buildExec: buildClaudeExec,
  buildInteractive: buildClaudeInteractive,
  buildHeadlessTurn: buildClaudeHeadlessTurn,
  parseOutputLine: parseClaudeLine,
  readUsageWindows: readStatusLineWindows,
  paneHints: copyPaneHints(CLAUDE_PANE_HINTS),
  seedInteractive: seedClaudeInteractive,
});
