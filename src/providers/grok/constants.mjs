import { OPENCODE_PANE_HINTS } from '../opencode/constants.mjs';
import { capabilities } from '../utils.mjs';

/**
 * Grok Build (`grok`), xAI's official coding agent CLI. Flags checked against
 * the user guide built into the npm build `@xai-official/grok` 1.0.112
 * (`14-headless-mode.md`, `07-mcp-servers.md`, `22-permissions-and-safety.md`),
 * 2026-12. Grok Build 2 (2.x) has not been checked: docs.grok.com's
 * reference for it lists neither `--prompt-file`, `--permission-mode` nor
 * `--trust`. The prompt goes in with `--prompt-file`, since a prompt on the
 * command line would show in `ps`. `--trust` grants folder trust, without
 * which Grok loads no project instructions (the orchestrator's AGENTS.md) at
 * startup; it also enables the folder's MCP servers, hooks and permission
 * rules, so only the orchestrator's own directory gets it, never a job's
 * checkout.
 */
export const GROK_FLAGS = Object.freeze({
  promptFile: '--prompt-file',
  outputFormat: '--output-format',
  streamingJson: 'streaming-json',
  cwd: '--cwd',
  model: '-m',
  resume: '-r',
  continue: '-c',
  permissionMode: '--permission-mode',
  rwPermissionMode: 'bypassPermissions',
  roPermissionMode: 'dontAsk',
  noAutoUpdate: '--no-auto-update',
  trust: '--trust',
});

/**
 * Env names the per-account `config.toml` expands at load time (Grok expands
 * `${VAR}` in `[mcp_servers.*]`).
 */
export const GROK_MCP_ENV = Object.freeze({
  url: 'VESPIARY_MCP_URL',
  token: 'VESPIARY_TOKEN',
});

export const GROK_MCP_CONFIG = `# Written by Vespiary: its MCP server, with URL and token taken from the job's environment.
[mcp_servers.vespiary]
url = "\${${GROK_MCP_ENV.url}}"
headers = { "Authorization" = "Bearer \${${GROK_MCP_ENV.token}}" }
`;

/**
 * The `end` stop reasons of a turn that finished, in snake_case. Any other
 * one is a failure: 1.0.112's guide lists `max_turn_requests`, `refusal`,
 * `cancelled`, `hook_blocked` and `hook_stopped` besides these, and asks
 * consumers to read a reason they don't know as not a success. `max_tokens`
 * cut only the last reply short; Grok's own `json` output reports it as a
 * success too.
 */
export const GROK_SUCCESS_STOP_REASONS = new Set(['end_turn', 'max_tokens']);

/** Where Grok Build reads MCP servers from, inside GROK_HOME. */
export const GROK_CONFIG_FILE = 'config.toml';

/** Where an orchestrator turn's prompt goes, inside its files directory. */
export const ORCHESTRATOR_PROMPT_FILE = 'orchestrator-prompt.md';

/** The model provider prefix OpenCode uses for xAI models. */
export const XAI_MODEL_PREFIX = 'xai/';

export const GROK_CLI_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  sandbox: true,
  mcp: true,
});

export const GROK_CREDENTIAL_ENV = Object.freeze(['XAI_API_KEY', 'GROK_HOME']);

/**
 * One set for both backends: Grok Build's TUI (strings from the 1.0.x binary:
 * Esc never cancels a turn, the working footer says "send a message to
 * interrupt") and OpenCode's, whose strings Grok Build does not print.
 */
export const GROK_PANE_HINTS = Object.freeze({
  busy: [/send a message to interrupt/i, ...OPENCODE_PANE_HINTS.busy],
  ready: [/^\s*[❯›]\s*$/m, ...OPENCODE_PANE_HINTS.ready],
  dialog: [
    /Allow Grok to|Do you trust this folder/i,
    ...OPENCODE_PANE_HINTS.dialog,
  ],
  limited: [
    /^\s*(?:Error:|■|⚠)?\s*(?:you.ve hit your|usage limit|weekly limit|quota exceeded)/i,
  ],
  prompt: [/^[❯›] /],
  reply: [/^\s*(?:Error:|■|⚠|●|Usage limit|Weekly limit|Quota exceeded)/i],
  login: [/Sign in to Grok|grok login --device-code/i],
  setup: [],
});
