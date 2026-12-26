import { accountEnv } from '../utils.mjs';
import {
  COPILOT_FLAGS,
  COPILOT_READ_ONLY_DENY,
  COPILOT_TOKEN_ENV,
} from './constants.mjs';

/** @import { BuildOptions, Invocation } from '../types.d.ts' */

/**
 * The variables Copilot reads an account's home and token from. An API-key
 * account holds a fine-grained token with the "Copilot Requests" permission.
 *
 * @param {string} authKind - How the account authenticates
 * @param {string | null} secret - Its token
 * @param {string | null} home - Its COPILOT_HOME
 * @returns {Record<string, string>} The credential variables
 */
export const copilotCredentialEnv = (authKind, secret, home) => {
  /** @type {Record<string, string>} */
  const env = home ? { COPILOT_HOME: home } : {};
  if (authKind === 'api_key' && secret) {
    env.COPILOT_GITHUB_TOKEN = secret;
  }

  return env;
};

/**
 * Vespiary's MCP server as `--additional-mcp-config` JSON. Remote server
 * headers expand `${VAR}`, so the token stays in the environment.
 *
 * @param {string} url - The MCP endpoint
 * @returns {string} The config
 */
const mcpConfig = url =>
  JSON.stringify({
    mcpServers: {
      vespiary: {
        type: 'http',
        url,
        headers: { Authorization: `Bearer \${${COPILOT_TOKEN_ENV}}` },
        tools: ['*'],
      },
    },
  });

/**
 * Permission flags. Nobody can answer a prompt in a headless run, so every
 * tool is allowed and Vespiary's own approvals and isolation gate the job; a
 * read-only job loses the file-writing tool and its extra roots.
 *
 * @param {BuildOptions} opts - The run's build options
 * @returns {string[]} The flags
 */
const permissionFlags = opts => {
  /** @type {string[]} */
  const args = [COPILOT_FLAGS.allowAllTools];
  if (opts.mode === 'ro') {
    args.push(`${COPILOT_FLAGS.denyTool}=${COPILOT_READ_ONLY_DENY}`);

    return args;
  }

  const directories = (opts.writableRoots ?? []).map(
    dir => `${COPILOT_FLAGS.addDir}=${dir}`
  );

  return args.concat(directories);
};

/**
 * `copilot` with the prompt on stdin and its events as JSONL. The built-in
 * MCP servers are off: the GitHub one acts as the signed-in user, past
 * Vespiary's approvals.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {string | undefined} sessionId - Session to resume
 * @returns {Invocation} The invocation
 */
const promptInvocation = (opts, sessionId) => {
  const model = opts.model ?? opts.settings.model;
  const args = [
    COPILOT_FLAGS.cd,
    opts.cwd,
    COPILOT_FLAGS.outputFormat,
    COPILOT_FLAGS.streamOff,
    COPILOT_FLAGS.noAskUser,
    COPILOT_FLAGS.noAutoUpdate,
    COPILOT_FLAGS.noColor,
    COPILOT_FLAGS.disableBuiltinMcps,
    ...permissionFlags(opts),
  ];
  if (model) {
    args.push(`${COPILOT_FLAGS.model}=${model}`);
  }

  if (sessionId) {
    args.push(`${COPILOT_FLAGS.resume}=${sessionId}`);
  }

  /** @type {Record<string, string>} */
  const env = {
    ...opts.settings.env,
    ...accountEnv(copilotCredentialEnv, opts.account),
  };
  if (opts.mcp) {
    args.push(`${COPILOT_FLAGS.mcpConfig}=${mcpConfig(opts.mcp.url)}`);
    env[COPILOT_TOKEN_ENV] = opts.mcp.token;
  }

  return {
    command: opts.settings.command ?? 'copilot',
    args: [...args, ...opts.settings.extraArgs],
    env,
    stdin: 'prompt',
    files: [],
    parser: 'copilot',
  };
};

/**
 * A swarm job.
 *
 * @param {BuildOptions} opts - The job's build options
 * @returns {Invocation} The job's invocation
 */
export const buildCopilotExec = opts => promptInvocation(opts, opts.sessionId);

/**
 * One headless orchestrator turn, resuming its session by id.
 *
 * @param {BuildOptions} opts - The orchestrator's build options
 * @returns {Invocation} The turn's invocation
 */
export const buildCopilotHeadlessTurn = opts =>
  promptInvocation(opts, opts.sessionId);

/**
 * Refuses the tmux orchestrator: see COPILOT_CAPABILITIES.
 *
 * @returns {never} Always throws
 */
export const buildCopilotInteractive = () => {
  throw new TypeError(
    'GitHub Copilot runs the orchestrator in headless mode only: set orchestrator.mode headless'
  );
};
