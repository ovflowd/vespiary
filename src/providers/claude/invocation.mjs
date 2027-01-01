import { join } from 'node:path';

import { pathExistsSync } from '#core/file-entry.mjs';
import { shellJoin } from '#core/shell.mjs';
import { claudeGateSettings } from '#security/gate.mjs';
import { compareVersions } from '#updates/versions.mjs';

import { PRIVATE_FILE_MODE } from '../constants.mjs';
import { accountEnv } from '../utils.mjs';
import {
  CLAUDE_CLASSIC_RENDERER,
  CLAUDE_FLAGS,
  CLAUDE_MCP_ALLOW_RULE,
  ISOLATION_ARGS,
  PRINT_ARGS,
  PROJECT_MEMORY_FILES,
} from './constants.mjs';
import { STATUS_LINE_FILE_ENV } from './status-line.mjs';

/** @import { BuildOptions, FileToWrite, Invocation } from '../types.d.ts' */

/**
 * A 0600 JSON config file in the run's own directory.
 *
 * @param {string} path - Where the file goes
 * @param {unknown} value - The config to write
 * @returns {FileToWrite} The file to write before launch
 */
const jsonFile = (path, value) => ({
  path,
  content: `${JSON.stringify(value, null, 2)}\n`,
  mode: PRIVATE_FILE_MODE,
});

/**
 * `--mcp-config` file for the Vespiary MCP server. The token is written
 * literally into a 0600 file of the run's own directory, which is removed when
 * the run ends.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {string} name - File name inside `filesDir`
 * @returns {FileToWrite | null} The file, or null without MCP or a files
 * directory
 */
const mcpConfigFile = (opts, name) => {
  if (!opts.mcp || !opts.filesDir) {
    return null;
  }

  return jsonFile(join(opts.filesDir, name), {
    mcpServers: {
      vespiary: {
        type: 'http',
        url: opts.mcp.url,
        headers: { Authorization: `Bearer ${opts.mcp.token}` },
      },
    },
  });
};

/**
 * `--settings` file: the gate as a PreToolUse hook on shell, edit and read
 * tools, and an allow rule for the Vespiary MCP tools. In `-p` runs a call
 * that needs approval is denied, and plan, default and acceptEdits modes ask
 * for MCP calls. `disableAllHooks` is pinned because these settings override
 * the same key from every other source. The orchestrator's TUI also gets a
 * status line that saves the usage windows Claude Code passes it, and the
 * classic renderer (`tui`, https://code.claude.com/docs/en/settings-reference#tui):
 * the guard and the chat view read its pane as the classic renderer draws it,
 * and with the key set Claude Code neither starts in fullscreen nor offers
 * the switch at startup in a dialog that holds every prompt back. An empty
 * `attribution.commit` hides the co-author line
 * (https://code.claude.com/docs/en/settings-reference#attribution-commit).
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {string} name - File name inside `filesDir`
 * @param {boolean} tui - It configures the orchestrator's TUI
 * @returns {FileToWrite | null} The file, or null when there is nothing to
 * configure
 */
const settingsFile = (opts, name, tui) => {
  const gateCommand = opts.gateCommand?.length ? opts.gateCommand : null;
  if (
    !opts.filesDir ||
    (!gateCommand && !opts.mcp && !opts.statusLine && !tui && !opts.noCoAuthor)
  ) {
    return null;
  }

  const gate = gateCommand
    ? {
        ...claudeGateSettings({
          argv: gateCommand,
          approvalTimeoutSec: opts.approvalTimeoutSec,
        }),
        disableAllHooks: false,
      }
    : {};
  const permissions = opts.mcp
    ? { permissions: { allow: [CLAUDE_MCP_ALLOW_RULE] } }
    : {};

  const statusLine = opts.statusLine
    ? {
        statusLine: {
          type: 'command',
          command: shellJoin(opts.statusLine.argv),
          padding: 0,
        },
      }
    : {};

  return jsonFile(join(opts.filesDir, name), {
    ...gate,
    ...permissions,
    ...statusLine,
    ...(opts.noCoAuthor && { attribution: { commit: '' } }),
    ...(tui && {
      tui: CLAUDE_CLASSIC_RENDERER,
      promptSuggestionEnabled: false,
    }),
  });
};

/**
 * Flags that keep a job's checkout from configuring Claude Code. In `-p` mode
 * Claude Code skips the workspace trust dialog, so the worktree's
 * `.claude/settings*.json` (hooks, env, permissions, `disableAllHooks`) and
 * `.mcp.json` servers would apply unasked; only user settings, Vespiary's
 * `--settings` file and its `--mcp-config` load. The project's CLAUDE.md is a
 * setting source too, so it is passed back in as system prompt text. A review
 * gets the one from before the work.
 *
 * @param {BuildOptions} opts - The job's build options
 * @returns {string[]} The isolation flags
 */
const jobIsolationFlags = opts => [
  ...ISOLATION_ARGS,
  ...PROJECT_MEMORY_FILES.flatMap(file => {
    const path = join(opts.cwd, file);
    const found =
      opts.instructionFiles?.includes(file) ??
      pathExistsSync(join(opts.instructionCwd ?? opts.cwd, file));

    return found ? [CLAUDE_FLAGS.appendSystemPromptFile, path] : [];
  }),
];

/**
 * Flags shared by every kind of run: permission mode, MCP, gate, model, extra
 * directories.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {{ prefix: string, tui?: boolean }} shape - File name prefix inside
 * `filesDir`, and whether the run is the orchestrator's TUI
 * @returns {{ args: string[], files: FileToWrite[] }} The flags and the config
 * files they point at
 */
const commonFlags = (opts, { prefix, tui = false }) => {
  const permissionMode =
    opts.mode === 'ro'
      ? CLAUDE_FLAGS.readOnlyMode
      : opts.settings.permissionMode;
  const args = [CLAUDE_FLAGS.permissionMode, permissionMode];
  /** @type {FileToWrite[]} */
  const files = [];
  const mcp = mcpConfigFile(opts, `${prefix}mcp.json`);
  if (mcp) {
    files.push(mcp);
    args.push(CLAUDE_FLAGS.mcpConfig, mcp.path);
  }

  const settings = settingsFile(opts, `${prefix}claude-settings.json`, tui);
  if (settings) {
    files.push(settings);
    args.push(CLAUDE_FLAGS.settings, settings.path);
  }

  if (opts.effort) {
    args.push('--effort', opts.effort);
  }
  if (opts.model) {
    args.push(CLAUDE_FLAGS.model, opts.model);
  }

  const directories = (opts.writableRoots ?? []).flatMap(dir => [
    CLAUDE_FLAGS.addDir,
    dir,
  ]);

  return { args: args.concat(directories), files };
};

/**
 * The variables Claude Code reads an account's credential from.
 *
 * @param {string} authKind - How the account authenticates
 * @param {string | null} secret - Its API key or OAuth token
 * @param {string | null} home - Its config directory, for a CLI login
 * @returns {Record<string, string>} The credential variables
 */
export const claudeCredentialEnv = (authKind, secret, home) => {
  if (authKind === 'api_key' && secret) {
    return { ANTHROPIC_API_KEY: secret };
  }

  if (authKind === 'oauth_token' && secret) {
    return { CLAUDE_CODE_OAUTH_TOKEN: secret };
  }

  if (authKind === 'cli_login' && home) {
    return { CLAUDE_CONFIG_DIR: home };
  }

  return {};
};

/**
 * Assembles an invocation from the run's own arguments around the common
 * flags.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {{ prefix: string, leading: string[], stdin: Invocation['stdin'], tui?: boolean }}
 * shape - Config file prefix, flags before the common ones, the stdin mode,
 * and whether the run is the orchestrator's TUI
 * @returns {Invocation} The invocation, without a trailing prompt argument
 */
const invocation = (opts, shape) => {
  if (opts.gateCommand?.length) {
    const version = opts.detected?.version ?? '';
    if (
      !/^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/.test(version) ||
      compareVersions(version, '2.1.295') < 0
    ) {
      throw new Error(
        `Gated sessions require Claude Code 2.1.295 or later for onFailure: block (detected ${version || 'unknown'}). Upgrade Claude Code and restart Vespiary.`
      );
    }
  }
  const common = commonFlags(opts, shape);

  return {
    command: opts.settings.command,
    args: [...shape.leading, ...common.args, ...opts.settings.extraArgs],
    env: {
      ...opts.settings.env,
      ...accountEnv(claudeCredentialEnv, opts.account),
    },
    stdin: shape.stdin,
    files: common.files,
    parser: 'claude',
  };
};

/**
 * A swarm job: print mode with the prompt on stdin, isolated from the
 * checkout's own Claude Code configuration.
 *
 * @param {BuildOptions} opts - The job's build options
 * @returns {Invocation} The job's invocation
 */
export const buildClaudeExec = opts =>
  invocation(opts, {
    prefix: '',
    leading: [
      ...PRINT_ARGS,
      ...jobIsolationFlags(opts),
      ...(opts.sessionId ? [CLAUDE_FLAGS.resume, opts.sessionId] : []),
    ],
    stdin: 'prompt',
  });

/**
 * The orchestrator's TUI, continuing its last conversation on request.
 *
 * @param {BuildOptions} opts - The orchestrator's build options
 * @returns {Invocation} The TUI's invocation
 */
export const buildClaudeInteractive = opts => {
  const run = invocation(opts, {
    prefix: 'orchestrator-',
    leading: opts.resume ? [CLAUDE_FLAGS.continue] : [],
    stdin: 'ignore',
    tui: true,
  });
  if (opts.statusLine) {
    run.env[STATUS_LINE_FILE_ENV] = opts.statusLine.file;
  }

  if (opts.initialPrompt) {
    run.args.push(opts.initialPrompt);
  }

  return run;
};

/**
 * One headless orchestrator turn, resuming its session by id.
 *
 * @param {BuildOptions} opts - The orchestrator's build options
 * @returns {Invocation} The turn's invocation
 */
export const buildClaudeHeadlessTurn = opts =>
  invocation(opts, {
    prefix: 'orchestrator-',
    leading: [
      ...PRINT_ARGS,
      ...(opts.sessionId ? [CLAUDE_FLAGS.resume, opts.sessionId] : []),
    ],
    stdin: 'prompt',
  });
