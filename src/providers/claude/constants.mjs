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
});

/** The most a status line command reads of its input. */
export const STATUS_LINE_INPUT_MAX = 1024 * 1024;
