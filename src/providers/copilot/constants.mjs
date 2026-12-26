import { capabilities } from '../utils.mjs';

/**
 * GitHub Copilot CLI (`copilot`, npm `@github/copilot`) flags, checked against
 * docs.github.com's CLI command and programmatic references and the 1.0.128
 * changelog (2026-12). A prompt piped to stdin runs like `-p` without putting
 * it on the command line. `--output-format json` prints the session's events
 * as JSONL and ends with a `result` record. `--resume=ID` continues a session
 * non-interactively only with an explicit id.
 */
export const COPILOT_FLAGS = Object.freeze({
  cd: '-C',
  outputFormat: '--output-format=json',
  streamOff: '--stream=off',
  noAskUser: '--no-ask-user',
  noAutoUpdate: '--no-auto-update',
  noColor: '--no-color',
  allowAllTools: '--allow-all-tools',
  denyTool: '--deny-tool',
  addDir: '--add-dir',
  model: '--model',
  resume: '--resume',
  mcpConfig: '--additional-mcp-config',
  disableBuiltinMcps: '--disable-builtin-mcps',
});

/**
 * The tool a read-only job is denied: creating and editing files. Copilot
 * has no read-only shell, so the shell stays allowed.
 */
export const COPILOT_READ_ONLY_DENY = 'write';

/** The variable the MCP server's Authorization header expands. */
export const COPILOT_TOKEN_ENV = 'VESPIARY_TOKEN';

/**
 * Copilot's state file in COPILOT_HOME: who is signed in, and the token when
 * there is no system keychain.
 */
export const COPILOT_CONFIG_FILE = 'config.json';

/** The variables Copilot takes a token from, in the order it reads them. */
export const COPILOT_TOKEN_VARS = Object.freeze([
  'COPILOT_GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
]);

/** The home Copilot uses without COPILOT_HOME, inside HOME. */
export const COPILOT_DEFAULT_HOME = '.copilot';

/**
 * Copilot has a TUI, but its screens have not been checked for the tmux
 * driver, so the orchestrator runs it in headless turns only.
 */
export const COPILOT_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  mcp: true,
});

/**
 * The token variable that beats every other (GH_TOKEN, GITHUB_TOKEN and the
 * saved login), and the home.
 */
export const COPILOT_CREDENTIAL_ENV = Object.freeze([
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_HOME',
]);

/** Host recorded by the Copilot CLI for GitHub logins. */
export const GITHUB_ORIGIN = 'https://github.com';
