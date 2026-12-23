import { join } from 'node:path';

import { grokExtraArgs } from '#config/grok-args.mjs';

import { PRIVATE_FILE_MODE } from '../constants.mjs';
import { accountEnv } from '../utils.mjs';
import { grokCliModel } from './backend.mjs';
import {
  GROK_CONFIG_FILE,
  GROK_FLAGS,
  GROK_MCP_CONFIG,
  GROK_MCP_ENV,
  ORCHESTRATOR_PROMPT_FILE,
} from './constants.mjs';
import { permissionFlags } from './permissions.mjs';

/**
 * @import {
 *   BuildOptions,
 *   FileToWrite,
 *   Invocation,
 *   RunKind,
 * } from '../types.d.ts'
 */

/**
 * The variables Grok Build reads an account's home and key from.
 *
 * @param {string} authKind - How the account authenticates
 * @param {string | null} secret - Its API key
 * @param {string | null} home - Its GROK_HOME
 * @returns {Record<string, string>} The credential variables
 */
export const grokCredentialEnv = (authKind, secret, home) => {
  /** @type {Record<string, string>} */
  const env = home ? { GROK_HOME: home } : {};
  if (authKind === 'api_key' && secret) {
    env.XAI_API_KEY = secret;
  }

  return env;
};

/**
 * The prompt file of a headless run. The executor hands jobs a prompt file;
 * an orchestrator turn brings its prompt as text, which goes into a 0600 file
 * of the run's own directory.
 *
 * @param {BuildOptions} opts - The run's build options
 * @returns {{ path: string, file: FileToWrite | null }} The prompt path, and
 * the file to write when there is one
 */
const headlessPromptFile = opts => {
  if (opts.promptFile) {
    return { path: opts.promptFile, file: null };
  }

  if (opts.initialPrompt === undefined || !opts.filesDir) {
    throw new TypeError(
      'grok headless runs need promptFile, or initialPrompt and filesDir'
    );
  }

  const path = join(opts.filesDir, ORCHESTRATOR_PROMPT_FILE);

  return {
    path,
    file: { path, content: opts.initialPrompt, mode: PRIVATE_FILE_MODE },
  };
};

/**
 * How a headless run starts: its prompt file, streaming JSON, and the session
 * a headless turn resumes.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {RunKind} kind - Exec or headless
 * @param {string} promptFile - The prompt file
 * @returns {string[]} The leading flags
 */
const headlessFlags = (opts, kind, promptFile) => [
  GROK_FLAGS.promptFile,
  promptFile,
  GROK_FLAGS.outputFormat,
  GROK_FLAGS.streamingJson,
  GROK_FLAGS.noAutoUpdate,
  ...(kind === 'headless' && opts.sessionId
    ? [GROK_FLAGS.resume, opts.sessionId]
    : []),
];

/**
 * Trust, working directory, permission mode, model and the user's extra args.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {RunKind} kind - The kind of run
 * @returns {string[]} The flags after the leading ones
 */
const runFlags = (opts, kind) => {
  const model = opts.model ?? opts.settings.model;

  return [
    ...(kind === 'exec' ? [] : [GROK_FLAGS.trust]),
    GROK_FLAGS.cwd,
    opts.cwd,
    ...permissionFlags(opts, kind),
    ...(model ? [GROK_FLAGS.model, grokCliModel(model)] : []),
    ...grokExtraArgs(opts.settings.extraArgs),
    ...(kind === 'interactive' && opts.initialPrompt
      ? [opts.initialPrompt]
      : []),
  ];
};

/**
 * Grok Build itself. MCP lives in GROK_HOME/config.toml; without an account
 * home there is no config of ours to put it in, and the operator's own
 * ~/.grok is never edited behind their back, so a job on the operator's login
 * runs without MCP.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {RunKind} kind - The kind of run
 * @returns {Invocation} The invocation
 */
export const buildGrokCli = (opts, kind) => {
  if (kind !== 'exec' && opts.mcp && !opts.account?.home) {
    throw new TypeError(
      'Grok Build reads MCP servers only from GROK_HOME/config.toml, so the Grok orchestrator needs a Grok account ' +
        "for Vespiary's tools: vespiary accounts add grok --cli-login (or --api-key)"
    );
  }

  const prompt = kind === 'interactive' ? null : headlessPromptFile(opts);
  const resume = opts.resume ? [GROK_FLAGS.continue] : [];
  const leading = prompt ? headlessFlags(opts, kind, prompt.path) : resume;
  /** @type {FileToWrite[]} */
  const files = prompt?.file ? [prompt.file] : [];
  /** @type {Record<string, string>} */
  const env = {
    ...opts.settings.env,
    ...accountEnv(grokCredentialEnv, opts.account),
  };
  if (opts.mcp && opts.account?.home) {
    files.push({
      path: join(opts.account.home, GROK_CONFIG_FILE),
      content: GROK_MCP_CONFIG,
      mode: PRIVATE_FILE_MODE,
      onlyIfMissing: true,
    });
    env[GROK_MCP_ENV.url] = opts.mcp.url;
    env[GROK_MCP_ENV.token] = opts.mcp.token;
  }

  return {
    command: opts.settings.command ?? 'grok',
    args: [...leading, ...runFlags(opts, kind)],
    env,
    stdin: 'ignore',
    files,
    parser: 'grok',
  };
};
