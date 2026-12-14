import { isAbsolute, resolve } from "node:path";

/**
 * Command-text rules of the PreToolUse gate (generic port of the legacy `orch_gate.py`).
 *
 * `deny`: credential access, never done by an agent. `ask`: administrative, destructive or history-rewriting actions
 * that need a human's approval. This is a seatbelt, not a sandbox: it matches command text, so it stops mistakes and
 * prompt-injected one-liners, not a deliberate bypass (obfuscation, another binary, a script). The real boundaries are
 * the credentials' scopes and the user the agents run as.
 */

/** @typedef {'deny' | 'ask'} GateDecision */
/** @typedef {{ decision: GateDecision, why: string } | null} GateVerdict */

/**
 * @typedef {object} GateRules
 * @property {boolean} enabled
 * @property {RegExp[]} extraDeny
 * @property {RegExp[]} extraAsk
 * @property {string[]} protectedPaths   absolute paths (files or directories) of Vespiary's own secrets
 * @property {string[]} protectedEditPaths  absolute paths whose edits need approval (config, instructions)
 */

const SECRET_ENV =
  "(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|CODEX_API_KEY|" +
  "XAI_API_KEY|PERPLEXITY_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AWS_SECRET_ACCESS_KEY|" +
  "AWS_SESSION_TOKEN|VESPIARY_[A-Z_]+|[A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*)";

const SENSITIVE_PATH = new RegExp(
  [
    String.raw`hosts\.yml`,
    String.raw`/\.config/gh(?:/|\b)`,
    String.raw`\.git-credentials\b`,
    String.raw`/\.netrc\b`,
    String.raw`\.credentials\.json`,
    String.raw`/\.codex/auth\.json`,
    String.raw`/opencode/auth\.json`,
    String.raw`/\.docker/config\.json`,
    String.raw`/\.aws/credentials`,
    String.raw`/\.config/gcloud/`,
    String.raw`/\.ssh/id_[a-z0-9]+\b(?!\.pub)`,
    String.raw`/lib/vespiary-signer\b`,
    String.raw`vespiary[^\s]*/master\.key`,
    String.raw`vespiary[^\s]*/gate\.json`,
    String.raw`\$\{?VESPIARY_GATE_CONFIG\b`,
    String.raw`/proc/[^\s/]+/environ`,
  ].join("|"),
);

const READONLY_START = /^\s*(?:sudo\s+(?:-\S+\s+)*)?(?:(?:ls|stat|test|file|wc|du|df)\b|\[\s)/;
/** Options that make those commands read a file's content as a list of names or patterns, and print it in errors. */
const READS_LISTED_FILE =
  /\s--(?:[\w-]*from|magic-file)\b|^\s*(?:sudo\s+(?:-\S+\s+)*)?(?:file\b.*\s-[a-zA-Z]*[fm]|du\b.*\s-[a-zA-Z]*X)/;

/** @type {[RegExp, string][]} */
const DENY = [
  [/\bgh\s+auth\s+(?:token|login|logout|refresh|switch|setup-git)\b/, "gh credential command (token/login/refresh)"],
  [/\bgit\s+credential\s+(?:fill|approve|reject)\b/, "git credential helper"],
  [/\bgit\s+credential-[a-z]+\s+get\b/, "git credential helper"],
  [
    new RegExp(
      String.raw`(?<![\w.-])(?:printenv|env|set|export\s+-p|declare\s+-[a-z]*x)\b[^|;&]*\b${SECRET_ENV}\b|` +
        String.raw`(?:echo|printf)\b[^|;&]*\$\{?${SECRET_ENV}\b`,
    ),
    "reading a token from the environment",
  ],
  [/\bvespiary\b[^|;&]*\bapprovals?\s+(?:approve|deny)\b/, "deciding an approval (only a human may)"],
  [/\/api\/v1\/approvals\/[^/\s]+\/(?:approve|deny)\b/, "deciding an approval (only a human may)"],
  [/vespiary\.sock\b/, "talking to the Vespiary admin socket"],
];

/** Whole-environment dumps, checked per command segment so `env FOO=1 cmd` and `/usr/bin/env node` stay allowed. */
const ENV_DUMP = /^(?:env|printenv|export(?:\s+-p)?|declare\s+-[a-z]*x|set)$/;

const GH_API_SENSITIVE = new RegExp(
  String.raw`(?:/?orgs/|/?user/(?:keys|gpg_keys|ssh_signing_keys|memberships|repos|emails)|` +
    String.raw`/?repos/[^/\s]+/[^/\s]+/(?:collaborators|invitations|hooks|keys|actions/(?:secrets|variables|runners|permissions)|rulesets|` +
    String.raw`branches/[^/\s]+/protection|environments|transfer|dependabot|codespaces|pages|autolinks|rename)|` +
    String.raw`/?applications|/?admin/|/?enterprises|/?teams/|/?user/(?:blocks|following|starred))`,
);
const GH_API_MUTATION = /(?:-X|--method)[ =]+(?:POST|PUT|PATCH|DELETE)|\s-[fF]\s|--(?:raw-)?field\b|--input\b/;

/** @type {[RegExp, string][]} */
const ASK = [
  [
    /\bgh\s+repo\s+(?:create|delete|edit|rename|archive|unarchive|transfer|deploy-key|set-default|fork)\b/,
    "gh repo administration",
  ],
  [/\bgh\s+(?:org|ruleset)\b/, "gh org/ruleset administration"],
  [/\bgh\s+(?:ssh-key|gpg-key)\s+(?:add|delete)\b/, "gh key administration"],
  [/\bgh\s+(?:secret|variable)\s+(?:set|delete|remove)\b/, "gh secret/variable change"],
  [
    /\bgh\s+(?:release\s+delete|workflow\s+(?:disable|enable)|cache\s+delete|codespace\s+delete|pr\s+merge|issue\s+delete)\b/,
    "gh destructive/merge action",
  ],
  [
    /\bgit\s+(?:-[Cc]\s+\S+\s+)*push\b[^|;&]*(?:\s-f\b|--force|--delete|\s-d\b|\s\+\S|\s:\S|--mirror|--tags|--prune)/,
    "git push that forces, deletes or rewrites",
  ],
  [/\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:filter-repo|filter-branch|update-ref\s+-d|replace\b)/, "git history rewrite"],
  [
    /\bgit\s+(?:-[Cc]\s+\S+\s+)*config\s+(?:--global|--system)\b(?!\s+(?:--get\b|--get-all\b|--get-regexp\b|--list\b|-l\b|--show-origin\b|--show-scope\b))/,
    "global git configuration",
  ],
  [
    /\bsudo\b[^|;&]*(?:visudo|\/etc\/sudoers|userdel|usermod|useradd|passwd|chpasswd|mkfs|iptables|nft\b|ufw|crontab\s+-r|setfacl\s+-R|chmod\s+-R|chown\s+-R\s+\S+\s+\/(?:\s|$))/,
    "system administration",
  ],
  [
    /\bsystemctl\s+(?:--user\s+)?(?:stop|disable|mask|kill)\b[^|;&]*(?:vespiary|docker|tailscale|sshd?)\b/,
    "stopping an infrastructure service",
  ],
  [
    /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:--\s+)?(?:\/|~|\$HOME|\/home\/[^/\s]+|\/root|\/var\/lib\/vespiary)\/?(?:\s|$)/,
    "recursive delete of a home or root directory",
  ],
  [
    /\bdocker\s+(?:system\s+prune\s+[^|;&]*(?:-a|--all|--volumes)|volume\s+(?:rm|prune)\s+[^|;&]*(?:-a|--all)|rm\s+-f\s+\$\()/,
    "docker bulk delete",
  ],
  [/\b(?:shred|wipefs)\b|\bdd\s+if=/, "destructive disk command"],
  [
    /\bvespiary\b\s+(?:config\s+(?:set|edit|import)|tokens|accounts|secrets|people|auth|nodes\s+(?:rm|drain)|messaging\s+(?:add|rm|enable|disable|pair|use-group)|init|install|signer|orchestrator\s+(?:stop|restart|use)|projects\s+(?:rm|add|set)|queue\s+clear|swarm\s+use)\b/,
    "Vespiary administration",
  ],
];

const EDIT_ASK_SOURCES = [
  String.raw`/\.claude/settings(?:\.local)?\.json$`,
  String.raw`/\.codex/config\.toml$`,
  String.raw`/opencode/opencode\.jsonc?$`,
  String.raw`/etc/sudoers`,
  String.raw`/etc/systemd/`,
  String.raw`/\.config/systemd/user/`,
  String.raw`/\.ssh/(?:authorized_keys|config)$`,
  String.raw`/\.gitconfig$`,
  String.raw`/\.config/git/config$`,
  String.raw`/crontab`,
];
const EDIT_ASK = new RegExp(EDIT_ASK_SOURCES.join("|"));
/** The same files named inside a command, where the path ends at a word boundary of the shell, not the string. */
const EDIT_ASK_IN_COMMAND = new RegExp(
  EDIT_ASK_SOURCES.map((source) => source.replace(/\$$/, String.raw`(?=$|[\s'"\`;|&)<>])`)).join("|"),
);

const READONLY_HEAD = /^(?:grep|egrep|fgrep|rg|cut|head|tail|cat|less|jq|wc)\b/;
const SAFE_SED = /^sed\s+-n\s+(['"])((?:\d+|\$)?(?:,(?:\d+|\$))?p|\/[^/]*\/p)\1(?:\s|$)/;
const EXEC_CONSTRUCT = /\$\(|`|<\(|>\(/;
/** Output redirections that write nothing a gate rule protects (`2>/dev/null`, `2>&1`). */
const HARMLESS_REDIRECT = /\d*>>?\s*\/dev\/null\b|\d*>&\d/g;
const SEPARATOR = /(;|&&|\|\||\||\n)/;

/** @param {string} value */
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** @param {string} text */
const squash = (text) => text.split(/\s+/).filter(Boolean).join(" ");

/**
 * Splits on `;`, `&&`, `||`, `|` and newlines that are outside quotes, keeping the separators: `[seg, sep, seg, ...]`.
 * With unbalanced quotes it falls back to the plain split (the safe side: more segments, more asks).
 * @param {string} cmd
 * @returns {string[]}
 */
export function splitSegments(cmd) {
  /** @type {string[]} */
  const out = [];
  let current = "";
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = /** @type {string} */ (cmd[i]);
    if (quote) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < cmd.length) {
        current += cmd[i + 1];
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (cmd.startsWith("&&", i) || cmd.startsWith("||", i)) {
      out.push(current, cmd.slice(i, i + 2));
      current = "";
      i++;
    } else if (ch === ";" || ch === "|" || ch === "\n") {
      out.push(current, ch);
      current = "";
    } else {
      current += ch;
    }
  }
  if (quote) return cmd.split(SEPARATOR);
  out.push(current);
  return out;
}

/**
 * A segment whose command only reads text, so a quoted gated phrase in it is a search pattern, not a command. awk and
 * sed can execute commands, so they only qualify in their plain forms.
 * @param {string} segment  trimmed
 */
function readonlyTextSegment(segment) {
  if (EXEC_CONSTRUCT.test(segment)) return false;
  if (READONLY_HEAD.test(segment)) return true;
  if (/^awk\b/.test(segment)) return !/system\s*\(|getline|\|\s*["']|\|&/.test(segment);
  return SAFE_SED.test(segment);
}

/** @param {string} text @param {string} needle */
const count = (text, needle) => text.split(needle).length - 1;

/**
 * For the `ask` rules only: echo/printf segments keep only their command substitutions (a gated phrase inside a printed
 * message is not the gated command, but `echo $(git config --global ...)` still asks), and read-only text tools get
 * their quoted arguments masked (`grep 'git config --global' f` is a search). Nested or unparseable substitutions keep
 * the whole segment; everything after a separator is its own segment, so `echo x && git ...`, `bash -c '...'`, `eval`
 * and `xargs` still ask. The `deny` rules always see the full text.
 * @param {string} cmd
 */
export function stripInert(cmd) {
  const kept = splitSegments(cmd).map((part) => {
    const segment = part.trim();
    if (/^(?:echo|printf)\b/.test(segment)) {
      const subs = [...segment.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map((match) => match[1] ?? match[2] ?? "");
      const opens = count(segment, "$(") + Math.floor(count(segment, "`") / 2);
      if (segment.includes("<(") || segment.includes(">(") || opens !== subs.length) return part;
      return ` ${subs.join(" ; ")} `;
    }
    if (readonlyTextSegment(segment)) return part.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
    return part;
  });
  return squash(kept.join(""));
}

/**
 * @param {string} text
 * @param {string[]} paths
 */
function mentionsPath(text, paths) {
  return paths.some((path) => new RegExp(`${escapeRegExp(path.replace(/\/+$/, ""))}(?=$|[/\\s'"\`;|&)<>])`).test(text));
}

/** @param {string} segment  trimmed */
const writesFile = (segment) => segment.replace(HARMLESS_REDIRECT, "").includes(">");

/**
 * A segment that only looks at files (`ls`, `stat`, `test`, ...): it may name a credential file without reading it.
 * @param {string} segment  trimmed
 */
const inspectsOnly = (segment) =>
  READONLY_START.test(segment) &&
  !READS_LISTED_FILE.test(segment) &&
  !EXEC_CONSTRUCT.test(segment) &&
  !writesFile(segment);

/**
 * A segment that at most reads files, so naming a protected file in it changes nothing.
 * @param {string} segment  trimmed
 */
const changesNothing = (segment) => inspectsOnly(segment) || (readonlyTextSegment(segment) && !writesFile(segment));

/**
 * @param {string} cmd
 * @param {GateRules} rules
 * @returns {GateVerdict}
 */
export function classifyBash(cmd, rules) {
  const flat = squash(cmd);
  for (const pattern of rules.extraDeny) {
    if (pattern.test(flat)) return { decision: "deny", why: `matches the configured deny rule ${pattern.source}` };
  }
  for (const [pattern, why] of DENY) {
    if (pattern.test(flat)) return { decision: "deny", why };
  }
  const parts = splitSegments(cmd);
  const segments = parts.filter((_, index) => index % 2 === 0).map((segment) => squash(segment));
  if (segments.some((segment) => ENV_DUMP.test(segment))) {
    return { decision: "deny", why: "dumping the environment (it holds tokens)" };
  }
  /**
   * A segment's output piped into `xargs`, a shell or any other command that acts on it carries the names it printed
   * there, so a read-only segment is only harmless when everything downstream of it is read-only too.
   * @param {number} index
   */
  const pipedSafely = (index) => {
    for (let next = index + 1; parts[2 * next - 1] === "|"; next++) {
      if (!changesNothing(/** @type {string} */ (segments[next]))) return false;
    }
    return true;
  };
  const secret = (/** @type {string} */ segment) =>
    SENSITIVE_PATH.test(segment) || mentionsPath(segment, rules.protectedPaths);
  if (segments.some((segment, index) => secret(segment) && !(inspectsOnly(segment) && pipedSafely(index)))) {
    return { decision: "deny", why: "access to a credential, key or protected Vespiary file" };
  }
  /** @type {string[]} */
  const reasons = [];
  const changesConfig = (/** @type {string} */ segment) =>
    EDIT_ASK_IN_COMMAND.test(segment) || mentionsPath(segment, rules.protectedEditPaths);
  if (segments.some((segment, index) => changesConfig(segment) && !(changesNothing(segment) && pipedSafely(index)))) {
    reasons.push("changing a security or system configuration file");
  }
  if (/\bgh\s+api\b/.test(flat)) {
    if (/(?:-X|--method)[ =]+DELETE/.test(flat)) reasons.push("gh api DELETE");
    else if (GH_API_MUTATION.test(flat) && GH_API_SENSITIVE.test(flat)) {
      reasons.push("gh api change to an organization, repository setting, key, secret or permission");
    }
  }
  if (
    /\b(?:curl|wget|http|httpie|xh)\b/.test(flat) &&
    /(?:api\.github\.com|github\.com)/.test(flat) &&
    /(?:Authorization|token\s|\s-u\s|--user|\bBearer\b)/.test(flat)
  ) {
    reasons.push("raw GitHub API call with credentials");
  }
  const active = stripInert(cmd);
  for (const [pattern, why] of ASK) {
    if (pattern.test(active)) reasons.push(why);
  }
  for (const pattern of rules.extraAsk) {
    if (pattern.test(active)) reasons.push(`matches the configured ask rule ${pattern.source}`);
  }
  return reasons.length > 0 ? { decision: "ask", why: [...new Set(reasons)].join("; ") } : null;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
/** Tools whose `command` runs in a shell: Monitor runs it in the background, PowerShell on Windows or with pwsh. */
export const SHELL_TOOLS = new Set(["Bash", "Monitor", "PowerShell"]);

/**
 * @param {string} tool
 * @param {Record<string, unknown>} input
 */
function toolPath(tool, input) {
  const value = input.file_path ?? input.notebook_path ?? input.path ?? (tool === "Glob" ? input.pattern : undefined);
  return typeof value === "string" ? value : "";
}

/**
 * The directory a Grep or Glob walks: its `path`, else the session's working directory, narrowed by the literal
 * directories that start a Glob pattern. Null when a relative search has no known working directory.
 * @param {string} tool
 * @param {Record<string, unknown>} input
 * @param {string | undefined} cwd
 */
function searchRoot(tool, input, cwd) {
  const path = typeof input.path === "string" && input.path ? input.path : ".";
  const pattern = tool === "Glob" && typeof input.pattern === "string" ? input.pattern : "";
  const parts = pattern.split("/");
  const wild = parts.findIndex((part) => /[*?[{]/.test(part));
  const literal = wild === -1 ? parts.slice(0, -1) : parts.slice(0, wild);
  const prefix = literal.join("/") || (pattern.startsWith("/") ? "/" : "");
  if (isAbsolute(prefix)) return resolve(prefix);
  if (isAbsolute(path)) return resolve(path, prefix);
  return cwd ? resolve(cwd, path, prefix) : null;
}

/**
 * Whether a recursive search from `root` reaches one of `paths`.
 * @param {string} root
 * @param {string[]} paths
 */
const reaches = (root, paths) =>
  paths.some((path) => path === root || path.startsWith(root === "/" ? "/" : `${root}/`));

/**
 * Classifies one tool call as Claude Code describes it to a PreToolUse hook.
 * @param {string} tool
 * @param {Record<string, unknown>} input
 * @param {GateRules} rules
 * @param {string} [cwd]  the session's working directory, which relative Grep and Glob searches start from
 * @returns {GateVerdict}
 */
export function classifyTool(tool, input, rules, cwd) {
  if (!rules.enabled) return null;
  if (SHELL_TOOLS.has(tool)) return classifyBash(typeof input.command === "string" ? input.command : "", rules);
  const root = SEARCH_TOOLS.has(tool) ? searchRoot(tool, input, cwd) : null;
  const path = toolPath(tool, input) || (root ?? "");
  if (!path) return null;
  const subject = `${tool} ${path}`;
  for (const pattern of rules.extraDeny) {
    if (pattern.test(subject)) return { decision: "deny", why: `matches the configured deny rule ${pattern.source}` };
  }
  const secret =
    SENSITIVE_PATH.test(path) ||
    mentionsPath(path, rules.protectedPaths) ||
    (root !== null && reaches(root, rules.protectedPaths));
  if (READ_TOOLS.has(tool)) return secret ? { decision: "deny", why: "reading a credential or key file" } : null;
  if (!EDIT_TOOLS.has(tool)) return null;
  if (secret) return { decision: "deny", why: "writing a credential, key or protected Vespiary file" };
  if (EDIT_ASK.test(path) || mentionsPath(path, rules.protectedEditPaths)) {
    return { decision: "ask", why: "editing a security or system configuration file" };
  }
  for (const pattern of rules.extraAsk) {
    if (pattern.test(subject)) return { decision: "ask", why: `matches the configured ask rule ${pattern.source}` };
  }
  return null;
}

/**
 * Compiles configured extra patterns; returns the ones that fail to compile separately so callers can report them.
 * @param {string[]} sources
 */
export function compilePatterns(sources) {
  /** @type {RegExp[]} */
  const patterns = [];
  /** @type {{ source: string, error: string }[]} */
  const invalid = [];
  for (const source of sources) {
    try {
      patterns.push(new RegExp(source));
    } catch (error) {
      invalid.push({ source, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { patterns, invalid };
}

/** Masks token-looking strings before a command reaches an audit line or an approval summary. */
const TOKEN_PATTERN =
  /\b(gh[pousr]_|github_pat_|sk-ant-[a-z0-9]*-?|sk-proj-|sk-|xai-|pplx-|vsp_|glpat-|xox[abprs]-|AKIA)[A-Za-z0-9_-]{6,}/g;

/** @param {string} text */
export function maskSecrets(text) {
  return text.replace(TOKEN_PATTERN, "$1***");
}

/** The built-in rule descriptions, for the dashboard and `vespiary gate rules`. */
export function describeRules() {
  return {
    deny: [
      ...DENY.map(([pattern, why]) => ({ why, pattern: pattern.source })),
      { why: "dumping the environment (it holds tokens)", pattern: ENV_DUMP.source },
      { why: "access to a credential, key or protected Vespiary file", pattern: SENSITIVE_PATH.source },
    ],
    ask: [
      { why: "gh api DELETE or change to org/repo settings, keys, secrets", pattern: GH_API_SENSITIVE.source },
      ...ASK.map(([pattern, why]) => ({ why, pattern: pattern.source })),
      { why: "editing a security or system configuration file", pattern: EDIT_ASK.source },
    ],
  };
}
