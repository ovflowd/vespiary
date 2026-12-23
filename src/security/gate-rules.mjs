import { isAbsolute, resolve } from 'node:path';

import {
  EDIT_TOOLS,
  READ_TOOLS,
  SEARCH_TOOLS,
  SHELL_TOOLS,
} from './constants.mjs';
import {
  ASK,
  CONTINUATION,
  CREDENTIAL,
  CREDENTIAL_FILE,
  DENY,
  EDIT_ASK,
  EDIT_ASK_IN_COMMAND,
  ENV_DUMP,
  GH_API,
  GH_API_DELETE,
  GH_API_MUTATION,
  GH_API_SENSITIVE,
  GLOB_WILDCARD,
  RAW_GITHUB_API,
  REASONS,
  SENSITIVE_PATH,
  TOKEN_PATTERN,
} from './patterns.mjs';
import {
  changesNothing,
  commandSegments,
  inspectsOnly,
  mentionsPath,
  pipedSafely,
  splitSegments,
  squash,
  stripInert,
} from './segments.mjs';

/**
 * @import {
 *   GateDecision,
 *   GateRules,
 *   GateVerdict,
 *   SplitCommand,
 *   ToolInput,
 * } from './types.d.ts'
 */

/**
 * The verdict of the first configured pattern that matches `subject`.
 *
 * @param {RegExp[]} patterns - The owner's extra patterns
 * @param {string} subject - What the patterns match against
 * @param {GateDecision} decision - The decision those patterns make
 * @returns {GateVerdict} The verdict, or null when none matches
 */
const configuredVerdict = (patterns, subject, decision) => {
  const pattern = patterns.find(candidate => candidate.test(subject));

  return pattern
    ? {
        decision,
        why: `matches the configured ${decision} rule ${pattern.source}`,
      }
    : null;
};

/**
 * Whether a segment names a credential or one of Vespiary's protected files.
 *
 * @param {string} segment - A squashed segment or a tool's path
 * @param {GateRules} rules - The gate's rules
 * @returns {boolean} True when it names a secret
 */
const namesSecret = (segment, rules) =>
  SENSITIVE_PATH.test(segment) || mentionsPath(segment, rules.protectedPaths);

/**
 * Whether a segment names a security or system configuration file.
 *
 * @param {string} segment - A squashed segment
 * @param {GateRules} rules - The gate's rules
 * @returns {boolean} True when it names one
 */
const namesConfig = (segment, rules) =>
  EDIT_ASK_IN_COMMAND.test(segment) ||
  mentionsPath(segment, rules.protectedEditPaths);

/**
 * The deny verdict of a shell command: configured and built-in deny rules on
 * the whole text, then environment dumps and secrets per segment (looking at a
 * credential file with `ls` or `stat` is fine, reading it is not).
 *
 * @param {SplitCommand} command - The split command
 * @param {GateRules} rules - The gate's rules
 * @returns {GateVerdict} A deny verdict, or null
 */
const denyCommand = (command, rules) => {
  const configured = configuredVerdict(rules.extraDeny, command.flat, 'deny');
  if (configured) {
    return configured;
  }

  const builtin = DENY.find(([pattern]) => pattern.test(command.flat));
  if (builtin) {
    return { decision: 'deny', why: builtin[1] };
  }

  if (command.segments.some(segment => ENV_DUMP.test(segment))) {
    return { decision: 'deny', why: REASONS.envDump };
  }

  const readsSecret = command.segments.some(
    (segment, index) =>
      namesSecret(segment, rules) &&
      !(inspectsOnly(segment) && pipedSafely(command, index))
  );

  return readsSecret ? { decision: 'deny', why: REASONS.secret } : null;
};

/**
 * Why a `gh api` call needs approval, if it does.
 *
 * @param {string} flat - The squashed command
 * @returns {string | null} The reason, or null
 */
const ghApiReason = flat => {
  if (!GH_API.test(flat)) {
    return null;
  }

  if (GH_API_DELETE.test(flat)) {
    return REASONS.ghApiDelete;
  }

  return GH_API_MUTATION.test(flat) && GH_API_SENSITIVE.test(flat)
    ? REASONS.ghApiChange
    : null;
};

/**
 * Every reason a shell command needs a human's approval: configuration changes,
 * GitHub API changes, the built-in ask rules and the configured ones, matched
 * against the command without its inert parts.
 *
 * @param {SplitCommand} command - The split command
 * @param {GateRules} rules - The gate's rules
 * @returns {string[]} The reasons, possibly repeated
 */
const askReasons = (command, rules) => {
  const changesConfig = command.segments.some(
    (segment, index) =>
      namesConfig(segment, rules) &&
      !(changesNothing(segment) && pipedSafely(command, index))
  );
  const active = stripInert(command.cmd);

  return [
    changesConfig ? REASONS.configChange : null,
    ghApiReason(command.flat),
    RAW_GITHUB_API.every(pattern => pattern.test(command.flat)) &&
    (CREDENTIAL.test(command.flat) ||
      command.segments.some(segment => CREDENTIAL_FILE.test(segment)))
      ? REASONS.rawGithubApi
      : null,
    ...ASK.filter(([pattern]) => pattern.test(active)).map(([, why]) => why),
    ...rules.extraAsk
      .filter(pattern => pattern.test(active))
      .map(pattern => `matches the configured ask rule ${pattern.source}`),
  ].filter(reason => reason !== null);
};

/**
 * Splits a command for the rules.
 *
 * @param {string} cmd - The command text
 * @returns {SplitCommand} The split command
 */
const splitCommand = cmd => {
  const parts = splitSegments(cmd);

  return { cmd, flat: squash(cmd), parts, segments: commandSegments(parts) };
};

/**
 * Classifies a shell command: with continued lines joined, as a shell runs
 * it, and as written, since a backslash that ends a comment or a PowerShell
 * line joins nothing.
 *
 * @param {string} cmd - The command text
 * @param {GateRules} rules - The gate's rules
 * @returns {GateVerdict} Deny, ask with every reason, or null
 */
export const classifyBash = (cmd, rules) => {
  const texts = new Set([cmd, cmd.replaceAll(CONTINUATION, '')]);
  const commands = [...texts].map(splitCommand);
  const denied = commands
    .map(command => denyCommand(command, rules))
    .find(verdict => verdict !== null);
  if (denied) {
    return denied;
  }

  const reasons = commands.flatMap(command => askReasons(command, rules));

  return reasons.length > 0
    ? { decision: 'ask', why: [...new Set(reasons)].join('; ') }
    : null;
};

/**
 * The file a file tool names: its path, or a Glob's pattern.
 *
 * @param {string} tool - The tool's name
 * @param {ToolInput} input - The tool's arguments
 * @returns {string} The path, or an empty string
 */
const toolPath = (tool, input) => {
  const value =
    input.file_path ??
    input.notebook_path ??
    input.path ??
    (tool === 'Glob' ? input.pattern : undefined);

  return typeof value === 'string' ? value : '';
};

/**
 * The directory a Grep or Glob walks: its `path`, else the session's working
 * directory, narrowed by the literal directories that start a Glob pattern.
 *
 * @param {string} tool - Grep or Glob
 * @param {ToolInput} input - The tool's arguments
 * @param {string | undefined} cwd - The session's working directory
 * @returns {string | null} The absolute root, or null when a relative search
 * has no known working directory
 */
const searchRoot = (tool, input, cwd) => {
  const path = typeof input.path === 'string' && input.path ? input.path : '.';
  const pattern =
    tool === 'Glob' && typeof input.pattern === 'string' ? input.pattern : '';
  const parts = pattern.split('/');
  const wild = parts.findIndex(part => GLOB_WILDCARD.test(part));
  const literal = wild === -1 ? parts.slice(0, -1) : parts.slice(0, wild);
  const prefix = literal.join('/') || (pattern.startsWith('/') ? '/' : '');
  if (isAbsolute(prefix)) {
    return resolve(prefix);
  }

  if (isAbsolute(path)) {
    return resolve(path, prefix);
  }

  return cwd ? resolve(cwd, path, prefix) : null;
};

/**
 * Whether a recursive search from `root` reaches one of `paths`.
 *
 * @param {string} root - The search's absolute root
 * @param {string[]} paths - Absolute protected paths
 * @returns {boolean} True when one of them lies under the root
 */
const reaches = (root, paths) =>
  paths.some(
    path => path === root || path.startsWith(root === '/' ? '/' : `${root}/`)
  );

/**
 * The verdict on a tool that writes `path`.
 *
 * @param {object} call - The call
 * @param {string} call.path - The file it writes
 * @param {string} call.subject - The tool name and path, for the configured
 * patterns
 * @param {boolean} call.secret - Whether the path is a protected secret
 * @param {GateRules} rules - The gate's rules
 * @returns {GateVerdict} Deny, ask or null
 */
const classifyEdit = ({ path, subject, secret }, rules) => {
  if (secret) {
    return { decision: 'deny', why: REASONS.writeSecret };
  }

  if (EDIT_ASK.test(path) || mentionsPath(path, rules.protectedEditPaths)) {
    return { decision: 'ask', why: REASONS.configEdit };
  }

  return configuredVerdict(rules.extraAsk, subject, 'ask');
};

/**
 * Classifies a tool that reads, searches or writes files.
 *
 * @param {object} call - The call
 * @param {string} call.tool - The tool's name
 * @param {ToolInput} call.input - The tool's arguments
 * @param {string} [call.cwd] - The session's working directory
 * @param {GateRules} rules - The gate's rules
 * @returns {GateVerdict} Deny, ask or null
 */
const classifyFileTool = ({ tool, input, cwd }, rules) => {
  const root = SEARCH_TOOLS.has(tool) ? searchRoot(tool, input, cwd) : null;
  const path = toolPath(tool, input) || (root ?? '');
  if (!path) {
    return null;
  }

  const subject = `${tool} ${path}`;
  const configured = configuredVerdict(rules.extraDeny, subject, 'deny');
  if (configured) {
    return configured;
  }

  const secret =
    namesSecret(path, rules) ||
    (root !== null && reaches(root, rules.protectedPaths));
  if (READ_TOOLS.has(tool)) {
    return secret ? { decision: 'deny', why: REASONS.readSecret } : null;
  }

  if (!EDIT_TOOLS.has(tool)) {
    return null;
  }

  return classifyEdit({ path, subject, secret }, rules);
};

/**
 * Classifies one tool call as Claude Code describes it to a PreToolUse hook.
 *
 * @param {string} tool - The tool's name
 * @param {ToolInput} input - The tool's arguments
 * @param {GateRules} rules - The gate's rules
 * @param {string} [cwd] - The session's working directory, which relative Grep
 * and Glob searches start from
 * @returns {GateVerdict} Deny, ask or null
 */
export const classifyTool = (tool, input, rules, cwd) => {
  if (!rules.enabled) {
    return null;
  }

  if (tool === 'mcp__vespiary__merge_queue_add') {
    return { decision: 'deny', why: 'merge queue controls are disabled' };
  }

  if (SHELL_TOOLS.has(tool)) {
    return classifyBash(
      typeof input.command === 'string' ? input.command : '',
      rules
    );
  }

  return classifyFileTool({ tool, input, cwd }, rules);
};

/**
 * Compiles configured extra patterns; returns the ones that fail to compile
 * separately so callers can report them.
 *
 * @param {string[]} sources - Regular expression sources
 * @returns
 * {{ patterns: RegExp[], invalid: { source: string, error: string }[] }} The
 * compiled and the invalid ones
 */
export const compilePatterns = sources => {
  /** @type {RegExp[]} */
  const patterns = [];
  /** @type {{ source: string, error: string }[]} */
  const invalid = [];
  for (const source of sources) {
    try {
      patterns.push(new RegExp(source));
    } catch (error) {
      invalid.push({
        source,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { patterns, invalid };
};

/**
 * Masks token-looking strings before a command reaches an audit line or an
 * approval summary.
 *
 * @param {string} text - Command text
 * @returns {string} The text with every token's secret part replaced by `***`
 */
export const maskSecrets = text => text.replaceAll(TOKEN_PATTERN, '$1***');

/**
 * The built-in rule descriptions, for the dashboard and `vespiary gate rules`.
 *
 * @returns
 * {{ deny: { why: string, pattern: string }[], ask: { why: string, pattern: string }[] }}
 * The rules
 */
export const describeRules = () => ({
  deny: [
    ...DENY.map(([pattern, why]) => ({ why, pattern: pattern.source })),
    { why: REASONS.envDump, pattern: ENV_DUMP.source },
    { why: REASONS.secret, pattern: SENSITIVE_PATH.source },
  ],
  ask: [
    { why: REASONS.ghApiListing, pattern: GH_API_SENSITIVE.source },
    ...ASK.map(([pattern, why]) => ({ why, pattern: pattern.source })),
    { why: REASONS.configEdit, pattern: EDIT_ASK.source },
  ],
});
