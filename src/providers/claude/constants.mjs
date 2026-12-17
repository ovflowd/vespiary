import { join } from 'node:path';

import { COMMON_BUSY, COMMON_DIALOG } from '../constants.mjs';
import { capabilities } from '../utils.mjs';

/**
 * Claude Code CLI flags, checked against
 * https://code.claude.com/docs/en/cli-reference (2026-12). Kept in one table so
 * a rename upstream is a one-line fix.
 */
export const CLAUDE_FLAGS = Object.freeze({
  print: '-p',
  outputFormat: '--output-format',
  streamJson: 'stream-json',
  verbose: '--verbose',
  permissionMode: '--permission-mode',
  mcpConfig: '--mcp-config',
  settings: '--settings',
  model: '--model',
  addDir: '--add-dir',
  resume: '--resume',
  continue: '--continue',
  readOnlyMode: 'plan',
  settingSources: '--setting-sources',
  userSettingsOnly: 'user',
  strictMcpConfig: '--strict-mcp-config',
  appendSystemPromptFile: '--append-system-prompt-file',
});

/** Print mode with the JSON event stream, for jobs and headless turns. */
export const PRINT_ARGS = Object.freeze([
  CLAUDE_FLAGS.print,
  CLAUDE_FLAGS.outputFormat,
  CLAUDE_FLAGS.streamJson,
  CLAUDE_FLAGS.verbose,
]);

/**
 * Permission rule that lets the agent call every Vespiary MCP tool; the
 * token's role decides which ones exist.
 */
export const CLAUDE_MCP_ALLOW_RULE = 'mcp__vespiary__*';

/**
 * Project memory files `--setting-sources user` stops loading, handed to a job
 * explicitly instead.
 */
export const PROJECT_MEMORY_FILES = Object.freeze([
  'CLAUDE.md',
  join('.claude', 'CLAUDE.md'),
]);

export const CLAUDE_CAPABILITIES = capabilities({
  orchestrator: true,
  swarm: true,
  headless: true,
  interactive: true,
  hooks: true,
  sandbox: true,
  mcp: true,
});

export const CLAUDE_CREDENTIAL_ENV = Object.freeze([
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
]);

/**
 * Claude Code's global config (account state, per-project trust) in
 * CLAUDE_CONFIG_DIR or HOME, and the older name it still reads first.
 */
export const CLAUDE_GLOBAL_CONFIG = '.claude.json';
export const CLAUDE_LEGACY_GLOBAL_CONFIG = '.config.json';

/**
 * A prompt it took shows as `> text` in its history, and its reply starts with
 * ⏺ (● on some terminals) or, for a notice, ⎿. A usage-limit notice is a ⎿
 * line that starts with the limit, e.g. "⎿  You've hit your weekly limit ·
 * resets Dec 19, 12am (UTC)" or "⎿  5-hour limit reached ∙ resets 3pm".
 */
export const CLAUDE_PANE_HINTS = Object.freeze({
  busy: [...COMMON_BUSY],
  ready: [/\? for shortcuts/i, /^\s*[>❯]\s*$/m],
  dialog: [...COMMON_DIALOG, /Do you want to use this API key\?/],
  limited: [
    /^\s*⎿\s+(?:You've|You have) (?:hit|reached) your\b.*\blimit\b/i,
    /^\s*⎿\s+(?:Claude (?:AI )?usage|[\w-]+) limit reached\b/i,
  ],
  prompt: [/^[>❯] \S/],
  reply: [/^\s*[⏺●⎿]/],
  // Without a usable login the TUI asks how to sign in, then waits on the
  // OAuth page's code; on a first run it asks for a theme, shows its security
  // notes and asks whether to trust the folder. None of them is a permission
  // dialog, and typing a nudge into one would answer it. classifyPane ignores
  // all of them while the input prompt is live, so a reply quoting a screen
  // does not read as one; the sign-in patterns also need what only the screen
  // shows (its numbered options, its code field, which a long OAuth URL keeps
  // in the tail when it pushes the "Browser didn't open?" line out).
  login: [
    /^\s*Select login method:\s*$[\s\S]*^\s*(?:❯\s*)?\d\.\s+(?:Claude account with subscription|Anthropic Console account)\b/m,
    /^\s*Paste code here if prompted >/m,
  ],
  // Each pattern pairs a screen's title with what only the screen shows (its
  // numbered options, its continue line), so a reply that quotes or echoes a
  // title, even on a line of its own, does not read as the screen.
  setup: [
    /^\s*Choose the text style that looks best with your terminal[\s\S]*^\s*(?:❯\s*)?\d\.\s+(?:Dark|Light) mode\b/m,
    // The theme picker's preview pushes its title out of the live tail, so
    // its numbered option alone is enough.
    /^\s*(?:❯\s*)?\d\.\s+Light mode \(ANSI colors only\)/m,
    /^\s*Security notes:\s*$[\s\S]*^\s*Press Enter to continue/m,
    /Is this a project you created or one you trust\?[\s\S]*\bNo, exit\b/,
    /Do you trust the files in this folder\?[\s\S]*\bNo, exit\b/,
    /^\s*Use Claude Code's terminal setup\?[\s\S]*\/terminal-setup/m,
    // An API key in the environment that this config has not seen yet.
    /Detected a custom API key in your environment[\s\S]*\b2\.\s+No \(recommended\)/,
  ],
});

/** The most a status line command reads of its input. */
export const STATUS_LINE_INPUT_MAX = 1024 * 1024;
