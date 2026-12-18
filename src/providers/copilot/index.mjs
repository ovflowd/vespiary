import { COPILOT_LOGIN_FLOWS } from '../login-flows.mjs';
import {
  COPILOT_CAPABILITIES,
  COPILOT_CONFIG_FILE,
  COPILOT_CREDENTIAL_ENV,
} from './constants.mjs';
import { detectCopilot } from './detect.mjs';
import {
  buildCopilotExec,
  buildCopilotHeadlessTurn,
  buildCopilotInteractive,
  copilotCredentialEnv,
} from './invocation.mjs';
import { parseCopilotLine } from './parser.mjs';

/** @import { ProviderAdapter } from '../types.d.ts' */

/**
 * The GitHub Copilot CLI adapter: swarm jobs, and the orchestrator in
 * headless turns.
 *
 * @returns {ProviderAdapter} The adapter
 */
export const createCopilotAdapter = () => ({
  id: 'copilot',
  label: 'GitHub Copilot',
  capabilities: COPILOT_CAPABILITIES,
  /**
   * The same in every configuration.
   *
   * @returns {typeof COPILOT_CAPABILITIES} A copy of the capabilities
   */
  capabilitiesFor: () => ({ ...COPILOT_CAPABILITIES }),
  /**
   * Every role, within the capabilities.
   *
   * @returns {null} No problem
   */
  checkRole: () => null,
  credentialEnv: [...COPILOT_CREDENTIAL_ENV],
  credentialEnvFor: copilotCredentialEnv,
  instructionsFile: 'AGENTS.md',
  loginFiles: [COPILOT_CONFIG_FILE],
  refreshesLogin: false,
  login: {
    args: ['login', '--device-code'],
    note: 'needs a GitHub account with Copilot',
    flows: [...COPILOT_LOGIN_FLOWS],
  },
  detect: detectCopilot,
  buildExec: buildCopilotExec,
  buildInteractive: buildCopilotInteractive,
  buildHeadlessTurn: buildCopilotHeadlessTurn,
  parseOutputLine: parseCopilotLine,
  paneHints: {
    busy: [],
    ready: [],
    dialog: [],
    limited: [],
    prompt: [],
    reply: [],
    login: [],
    setup: [],
  },
});
