import { join } from 'node:path';

import { detectWithLogin } from '../detect.mjs';
import { CODEX_LOGIN_FLOWS } from '../login-flows.mjs';
import { CODEX_STORED_LOGIN } from '../stored-logins.mjs';
import { readCodexWindows } from '../usage-windows.mjs';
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
 *   ObservedWindow,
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
  storedLogin: CODEX_STORED_LOGIN,
  login: {
    args: ['login'],
    note: 'without a browser on this machine, add --device-auth',
    flows: [...CODEX_LOGIN_FLOWS],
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
  /**
   * Codex prints no usage windows in its stream, but its session logs carry
   * them: read the newest from CODEX_HOME (default `~/.codex`).
   *
   * @param {Record<string, string>} env - The run's environment
   * @returns {Promise<ObservedWindow[]>} The windows
   */
  readUsageWindows: env => {
    const home = env.CODEX_HOME ?? (env.HOME ? join(env.HOME, '.codex') : null);

    return home ? readCodexWindows(home) : Promise.resolve([]);
  },
  paneHints: copyPaneHints(CODEX_PANE_HINTS),
});
