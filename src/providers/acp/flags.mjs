import { CLAUDE_FLAGS } from '#providers/claude/constants.mjs';

import { ADAPTER_MODES } from './constants.mjs';

/**
 * What a run of `claude -p` asks for, as a session of the adapter takes it.
 *
 * @typedef {object} Session
 * @property {string} [resume] - The session to continue
 * @property {string} mode - Its permission mode
 * @property {string} [settings] - The settings file with the gate
 * @property {string} [mcpConfig] - The MCP file, which holds the token
 * @property {string} [model] - Its model
 * @property {string} [effort] - Its effort
 * @property {string[]} addDirs - Folders it may write beside its own
 * @property {string[]} promptFiles - Files appended to the system prompt
 */

/** @type {ReadonlyMap<string, keyof Session>} */
const VALUES = new Map([
  [CLAUDE_FLAGS.resume, 'resume'],
  [CLAUDE_FLAGS.permissionMode, 'mode'],
  [CLAUDE_FLAGS.settings, 'settings'],
  [CLAUDE_FLAGS.mcpConfig, 'mcpConfig'],
  [CLAUDE_FLAGS.model, 'model'],
  ['--effort', 'effort'],
]);

/** @type {ReadonlyMap<string, 'addDirs' | 'promptFiles'>} */
const LISTS = new Map([
  [CLAUDE_FLAGS.addDir, 'addDirs'],
  [CLAUDE_FLAGS.appendSystemPromptFile, 'promptFiles'],
]);

/** What a job always runs with, and the session always has. */
const REQUIRED = [
  CLAUDE_FLAGS.print,
  CLAUDE_FLAGS.outputFormat,
  CLAUDE_FLAGS.verbose,
  CLAUDE_FLAGS.settingSources,
  CLAUDE_FLAGS.strictMcpConfig,
];

/** The flags that only go with one value. */
/** @type {ReadonlyMap<string, string>} */
const FIXED = new Map([
  [CLAUDE_FLAGS.outputFormat, CLAUDE_FLAGS.streamJson],
  [CLAUDE_FLAGS.settingSources, CLAUDE_FLAGS.userSettingsOnly],
]);

/** @type {ReadonlySet<string>} */
const SWITCHES = new Set([
  CLAUDE_FLAGS.print,
  CLAUDE_FLAGS.verbose,
  CLAUDE_FLAGS.strictMcpConfig,
]);

/**
 * Maps the arguments of a job's `claude` command to a session. Every flag must
 * have a form there, so a flag added later keeps its runs on the CLI until
 * somebody maps it.
 *
 * @param {string[]} args - The CLI's arguments
 * @returns {{ session: Session } | { unmapped: string }} The session, or the
 * first argument that has no such form
 */
export const claudeSession = args => {
  /** @type {Record<string, any>} */
  const session = { addDirs: [], promptFiles: [] };
  const seen = new Set();

  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const list = LISTS.get(flag);
    if (SWITCHES.has(flag)) {
      seen.add(flag);
      continue;
    }

    const value = args[++index];
    if (value === undefined) {
      return { unmapped: flag };
    }
    if (list) {
      session[list].push(value);
      continue;
    }

    const key = VALUES.get(flag);
    const fixed = FIXED.get(flag);
    if (seen.has(flag) || (!key && fixed !== value)) {
      return { unmapped: flag };
    }
    seen.add(flag);
    if (key) {
      session[key] = value;
    }
  }

  const missing = REQUIRED.find(flag => !seen.has(flag));
  if (missing) {
    return { unmapped: `a run without ${missing}` };
  }
  if (!ADAPTER_MODES.includes(session.mode)) {
    return { unmapped: `${CLAUDE_FLAGS.permissionMode} ${session.mode}` };
  }

  return { session: /** @type {Session} */ (session) };
};
