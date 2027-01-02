/**
 * Command-text rules of the PreToolUse gate.
 *
 * `deny`: credential access, never done by an agent. `ask`: administrative,
 * destructive or history-rewriting actions that need a human's approval. This
 * is a seatbelt, not a sandbox: it matches command text, so it stops mistakes
 * and prompt-injected one-liners, not a deliberate bypass (obfuscation, another
 * binary, a script). The real boundaries are the credentials' scopes and the
 * user the agents run as.
 */

/**
 * The reasons several rules share, so a verdict and the rule listing say the
 * same thing.
 */
export const REASONS = Object.freeze({
  envDump: 'dumping the environment (it holds tokens)',
  secret: 'access to a credential, key or protected Vespiary file',
  readSecret: 'reading a credential or key file',
  writeSecret: 'writing a credential, key or protected Vespiary file',
  configChange: 'changing a security or system configuration file',
  configEdit: 'editing a security or system configuration file',
  ghApiDelete: 'gh api DELETE',
  ghApiChange:
    'gh api change to an organization, repository setting, key, secret or permission',
  ghApiListing: 'gh api DELETE or change to org/repo settings, keys, secrets',
  rawGithubApi: 'raw GitHub API call with credentials',
  adminSocket: 'talking to the Vespiary admin socket',
  administration: 'Vespiary administration',
});

const SECRET_ENV =
  '(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|COPILOT_GITHUB_TOKEN|OPENAI_API_KEY|CODEX_API_KEY|' +
  'XAI_API_KEY|PERPLEXITY_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AWS_SECRET_ACCESS_KEY|' +
  'AWS_SESSION_TOKEN|VESPIARY_[A-Z_]+|[A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*)';

/** The id of an account or a job in a path, or a wildcard for it. */
const STORED_ID = String.raw`(?:[a-z]+_[0-9a-z*?]+|\*)`;

export const SENSITIVE_PATH = new RegExp(
  [
    String.raw`hosts\.yml`,
    String.raw`/\.config/gh(?:/|\b)`,
    String.raw`\.git-credentials\b`,
    String.raw`/\.netrc\b`,
    String.raw`\.credentials\.json`,
    String.raw`/\.(?:codex|grok)/auth\.json`,
    String.raw`/\.copilot/config\.json`,
    String.raw`/opencode/auth\.json`,
    // Only the logins: Claude Code reads its own session files beside them.
    String.raw`/(?:accounts/${STORED_ID}|jobs/${STORED_ID}/account)/(?:auth|config)\.json`,
    String.raw`/glab(?:-cli)?/config\.yml`,
    String.raw`/\.docker/config\.json`,
    String.raw`/\.aws/credentials`,
    String.raw`/\.config/gcloud/`,
    String.raw`/\.ssh/id_[a-z0-9]+\b(?!\.pub)`,
    String.raw`/lib/vespiary-signer\b`,
    String.raw`vespiary[^\s]*/master\.key`,
    String.raw`vespiary[^\s]*/(?:backup\.key|restore-pending\.json)`,
    String.raw`vespiary[^\s]*/git/key-`,
    String.raw`vespiary[^\s]*/gate\.json`,
    String.raw`\$\{?VESPIARY_GATE_CONFIG\b`,
    String.raw`/proc/[^\s/]+/environ`,
  ].join('|')
);

/** Commands that only look at files (`ls`, `stat`, `test`, ...). */
export const READONLY_START =
  /^\s*(?:sudo\s+(?:-\S+\s+)*)?(?:(?:ls|stat|test|file|wc|du|df)\b|\[\s)/;

/**
 * Options that make those commands read a file's content as a list of names or
 * patterns, and print it in errors.
 */
export const READS_LISTED_FILE =
  /\s--(?:[\w-]*from|magic-file)\b|^\s*(?:sudo\s+(?:-\S+\s+)*)?(?:file\b.*\s-[a-zA-Z]*[fm]|du\b.*\s-[a-zA-Z]*X)/;

/**
 * What the CLI accepts between a group and its subcommand: a bare `--`. It
 * refuses options there, and allowing them would match `-R x/vespiary --title`.
 */
const GAP = String.raw`(?:\s+--)?\s+`;

/** @type {[RegExp, string][]} */
export const DENY = [
  [
    /\bgh\s+auth\s+(?:token|login|logout|refresh|switch|setup-git)\b/,
    'gh credential command (token/login/refresh)',
  ],
  [/\bgit\s+credential\s+(?:fill|approve|reject)\b/, 'git credential helper'],
  [/\bgit\s+credential-[a-z]+\s+get\b/, 'git credential helper'],
  [
    new RegExp(
      String.raw`(?<![\w.-])(?:printenv|export\s+-p|declare\s+-[a-z]*x)\b[^|;&]*\b${SECRET_ENV}\b|` +
        String.raw`(?:echo|printf)\b[^|;&]*\$\{?${SECRET_ENV}\b|` +
        // PowerShell's `$env:NAME`, and jq's `env.NAME` and `$ENV["NAME"]`.
        String.raw`\b[Ee]nv:${SECRET_ENV}\b|` +
        String.raw`\bjq\b[^;&]*(?:\$ENV|(?<![\w.-])env)[.["'\\]+${SECRET_ENV}\b`
    ),
    'reading a token from the environment',
  ],
  [
    new RegExp(
      String.raw`\bvespiary\b[^|;&]*\bapprovals?${GAP}(?:approve|bulk-approve|bulk-decide|choose|deny|dismiss)\b`
    ),
    'deciding an approval (only a human may)',
  ],
  [
    /\/api\/v1\/approvals\/(?:bulk-(?:approve|decide)|[^/\s]+\/(?:approve|choose|deny|dismiss))\b/,
    'deciding an approval (only a human may)',
  ],
  [
    /\bvespiary\b[^|;&]*\bmerge[-_]?queue\b|\/api\/v1\/(?:settings\/)?merge[-_]?queue\b/i,
    'using the merge queue from a shell (use the merge_queue tools)',
  ],
  // Over the socket the CLI writes a chat account down, or makes a link code,
  // for anybody: an agent asked in chat would hand one person another's.
  [
    new RegExp(
      String.raw`\bvespiary\b[^|;&]*\bpeople(?:["']?${GAP}["']?link(?:-code)?(?![\w-])|\b[^|;&]*\s["']?--identity\b)`
    ),
    'linking a chat account (its person does, with a link code from the dashboard)',
  ],
  [/vespiary\.sock\b/, REASONS.adminSocket],
  // `mcp serve` relays MCP to the socket, as an operator or any role asked.
  [
    new RegExp(String.raw`\bvespiary\b[^|;&]*\bmcp${GAP}serve\b`),
    REASONS.adminSocket,
  ],
];

/**
 * Whole-environment dumps, checked per command segment so `env FOO=1 cmd` and
 * `/usr/bin/env node` stay allowed.
 */
export const ENV_DUMP =
  /^(?:env|printenv|export(?:\s+-p)?|declare\s+-[a-z]*x|set)$/;

export const GH_API = /\bgh\s+api\b/;
export const GH_API_DELETE = /(?:-X|--method)[ =]*["']?DELETE/;
export const GH_API_SENSITIVE = new RegExp(
  String.raw`(?:/?orgs/|/?user/(?:keys|gpg_keys|ssh_signing_keys|memberships|repos|emails)|` +
    String.raw`/?repos/[^/\s]+/[^/\s]+/(?:collaborators|invitations|hooks|keys|actions/(?:secrets|variables|runners|permissions)|rulesets|` +
    String.raw`branches/[^/\s]+/protection|environments|transfer|dependabot|codespaces|pages|autolinks|rename)|` +
    String.raw`/?applications|/?admin/|/?enterprises|/?teams/|/?user/(?:blocks|following|starred))`
);
export const GH_API_MUTATION =
  /(?:-X|--method)[ =]*["']?(?:POST|PUT|PATCH|DELETE)|\s-[fF]\s|--(?:raw-)?field\b|--input\b/;

/**
 * An HTTP client and GitHub's API host in the same command. With a credential
 * in it too, or in a file the client reads, the call needs approval.
 * Host names and header names are case-insensitive, and so are binary names
 * on macOS and Windows filesystems (`CURL` runs curl), so the patterns are too.
 * They look anywhere in the command, never at a parsed URL: matching more
 * only asks more.
 */
export const RAW_GITHUB_API = [
  /\b(?:curl|wget|http|httpie|xh)\b/i,
  /github\.com/i,
];
export const CREDENTIAL = /(?:authorization|token\s|\s-u\s|--user|\bbearer\b)/i;

/**
 * curl or wget reading headers or a login from a file, which is as good as a
 * credential in the command. Checked per command segment: other programs have
 * a `--config` too. `-n` is curl's only, since wget has `-nc` and `-nv`, and
 * only before a pipe: many programs have one, and quotes keep `$(curl … | head
 * -n 1)` in one segment.
 */
export const CREDENTIAL_FILE =
  /\b(?:curl\b[^|]*\s-(?-i:[a-mo-zA-Z\d]*n[a-zA-Z\d]*)(?=["'\s]|$)|(?:curl|wget)\b.*\s(?:-[a-z\d]*(?:h\s*["']?@|(?-i:K))|--header[ =]["']?@|--config\b|--netrc))/i;

/**
 * The `vespiary` commands that change who or what Vespiary trusts: people,
 * credentials, settings, connections to something outside, what runs on a
 * machine and the rules for approvals. A group that also reads names only the
 * commands that change something, under every alias: a missing alias is a way
 * around the gate. The patterns hold no literal space, which stands for `GAP`.
 */
const VESPIARY_ADMIN = [
  'accounts',
  'approvals standing (?:create|edit|revoke)',
  'auth',
  // Only with a file, which the command needs: `cp -r vespiary backup` passes.
  String.raw`backup(?=\s+[^\s|;&])`,
  'backup-key',
  String.raw`restore(?=\s+[^\s|;&])`,
  'store (?:move|undo)',
  'config (?:add|edit|import|remove|reset|set|unset)',
  'git accounts (?:add|login|remove|rm|set)',
  'git hosts (?:connect|disable-ci-write|enable-ci-write|oauth-finish|replace)',
  'git map (?:projects-account|remove|rm|set|token)',
  'git profiles (?:add|remove|rm|set)',
  'groups (?:add|remove|rm|set)',
  'init',
  'install',
  'integrations (?:accept|add|login|pin|remove|rm)',
  'mcp clients (?:remove|rm)',
  // What later agents are told.
  'memory (?:approve|create|import|merge|pin|restore|update)',
  'mcp-servers (?:apply|import)',
  'messaging (?:add|approvals|connect|disable|disconnect|enable|logout|pair|progress|qr|remove|rm|set|use-group|voice)',
  'models pull',
  'nodes (?:add|drain|remove|rm|undrain)',
  String.raw`nodes labels\b[^|;&]*\s--set`,
  String.raw`nodes limits\b[^|;&]*\s--(?:clear|cores|jobs|load-per-cpu|max-total|memory-max|reserve-for-host|tasks-max)`,
  String.raw`nodes (?:capabilities|caps)\b[^|;&]*\s--(?:disable|enable)`,
  'nodes files accept',
  String.raw`nodes files policy\b[^|;&]*\s--(?:disabled-roots|outbox-fetch|queue-while-asleep|read-fetch|writes)`,
  'orchestrator (?:disable|enable|restart|start|stop|use)',
  // Without a text or `--clear` it only shows it.
  String.raw`orchestrator prompt(?!(?:\s+--json)*\s*(?:$|[|;&)]|\d*>))`,
  'orchestrators (?:add|remove|restart|rm|set|start|stop)',
  'people',
  'projects (?:add|import|remove|rm|set)',
  String.raw`projects checks\b[^|;&]*\s--(?:everything|leave-out|set|without-you)`,
  String.raw`projects policy\b[^|;&]*\s--(?:confirm|set)`,
  'projects sources (?:add|pin|remove|rm|update)',
  // Spends an account's tokens.
  'providers conform',
  // Without `on` or `off` it only reads the switch.
  String.raw`providers acp\b[^|;&]*\s["']?(?:off|on)`,
  'queue clear',
  'runners (?:add|drain|login|pair|remove|restart|rm|set|start|stop)',
  'secrets',
  'setup-code',
  'signer',
  'swarm (?:attempts|max-jobs|mode|review|stall|timeout|use)',
  'swarm fallbacks set',
  // Publishes text to a Git host.
  'tasks make-issue',
  'tokens',
  'updates (?:apply|cancel)',
  String.raw`updates cluster\b[^|;&]*\s["']?(?:cancel|pause|resume|start)`,
];

/** @type {[RegExp, string][]} */
export const ASK = [
  [
    /\bgh\s+repo\s+(?:create|delete|edit|rename|archive|unarchive|transfer|deploy-key|set-default|fork)\b/,
    'gh repo administration',
  ],
  [/\bgh\s+(?:org|ruleset)\b/, 'gh org/ruleset administration'],
  [/\bgh\s+(?:ssh-key|gpg-key)\s+(?:add|delete)\b/, 'gh key administration'],
  [
    /\bgh\s+(?:secret|variable)\s+(?:set|delete|remove)\b/,
    'gh secret/variable change',
  ],
  [
    /\bgh\s+(?:release\s+delete|workflow\s+(?:disable|enable)|cache\s+delete|codespace\s+delete|pr\s+merge|issue\s+delete)\b/,
    'gh destructive/merge action',
  ],
  [
    /\bgit\s+(?:-[Cc]\s+\S+\s+)*push\b[^|;&]*(?:\s-f\b|--force|--delete|\s-d\b|\s\+\S|\s:\S|--mirror|--tags|--prune)/,
    'git push that forces, deletes or rewrites',
  ],
  [
    /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:filter-repo|filter-branch|update-ref\s+-d|replace\b)/,
    'git history rewrite',
  ],
  [
    /\bgit\s+(?:-[Cc]\s+\S+\s+)*config\s+(?:--global|--system)\b(?!\s+(?:--get\b|--get-all\b|--get-regexp\b|--list\b|-l\b|--show-origin\b|--show-scope\b))/,
    'global git configuration',
  ],
  [
    /\bsudo\b[^|;&]*(?:visudo|\/etc\/sudoers|userdel|usermod|useradd|passwd|chpasswd|mkfs|iptables|nft\b|ufw|crontab\s+-r|setfacl\s+-R|chmod\s+-R|chown\s+-R\s+\S+\s+\/(?:\s|$))/,
    'system administration',
  ],
  [
    /\bsystemctl\s+(?:--user\s+)?(?:stop|disable|mask|kill)\b[^|;&]*(?:vespiary|docker|tailscale|sshd?)\b/,
    'stopping an infrastructure service',
  ],
  // Only the first target: line breaks count as spaces here, so looking further
  // would ask about `rm -rf dist` with `ls /` on the next line.
  [
    /\brm\s+(?=(?:-\S+\s+)*-(?:[a-zA-Z]*[rR]|-recursive))(?:-\S+\s+)+["']?(?:\/|~|\$\{?HOME\}?|\/home\/[^/\s"']+|\/root|\/var\/lib\/vespiary)["']?\/?\*?["']?(?:[\s;|&)]|$)/,
    'recursive delete of a home or root directory',
  ],
  [
    /\bdocker\s+(?:system\s+prune\s+[^|;&]*(?:-a|--all|--volumes)|volume\s+(?:rm|prune)\s+[^|;&]*(?:-a|--all)|rm\s+-f\s+\$\()/,
    'docker bulk delete',
  ],
  [/\b(?:shred|wipefs)\b|\bdd\s+if=/, 'destructive disk command'],
  [
    new RegExp(
      String.raw`\bvespiary(?:\.mjs)?["']?${GAP}(?:${VESPIARY_ADMIN.map(command => command.replaceAll(' ', GAP)).join('|')})\b`
    ),
    REASONS.administration,
  ],
];

const EDIT_ASK_SOURCES = [
  String.raw`/\.claude/settings(?:\.local)?\.json$`,
  String.raw`/\.codex/config\.toml$`,
  String.raw`/\.copilot/(?:settings|mcp-config|permissions-config|config)\.json$`,
  String.raw`/\.copilot/hooks/`,
  String.raw`/opencode/opencode\.jsonc?$`,
  String.raw`/etc/sudoers`,
  String.raw`/etc/systemd/`,
  String.raw`/\.config/systemd/user/`,
  String.raw`/\.ssh/(?:authorized_keys|config)$`,
  String.raw`/\.gitconfig$`,
  String.raw`/\.config/git/config$`,
  String.raw`/crontab`,
];

export const EDIT_ASK = new RegExp(EDIT_ASK_SOURCES.join('|'));

/**
 * The same files named inside a command, where the path ends at a word boundary
 * of the shell, not the string.
 */
export const EDIT_ASK_IN_COMMAND = new RegExp(
  EDIT_ASK_SOURCES.map(source =>
    source.replace(/\$$/, String.raw`(?=$|[\s'"\`;|&)<>])`)
  ).join('|')
);

/**
 * Text tools that only read, so a quoted gated phrase in their arguments is a
 * search pattern.
 */
export const READONLY_HEAD =
  /^(?:grep|egrep|fgrep|rg|cut|head|tail|cat|less|jq|wc)\b/;
export const AWK = /^awk\b/;
export const AWK_EXECUTES = /system\s*\(|getline|\|\s*["']|\|&/;
export const SAFE_SED =
  /^sed\s+-n\s+(['"])((?:\d+|\$)?(?:,(?:\d+|\$))?p|\/[^/]*\/p)\1(?:\s|$)/;
export const EXEC_CONSTRUCT = /\$\(|`|<\(|>\(/;

/**
 * Output redirections that write nothing a gate rule protects (`2>/dev/null`,
 * `2>&1`).
 */
export const HARMLESS_REDIRECT = /\d*>>?\s*\/dev\/null\b|\d*>&\d/g;

/** A line that goes on in the next one. */
export const CONTINUATION = /\\\r?\n/g;

export const SEPARATOR = /(;|&&|\|\||\||\n)/;
export const PRINTS = /^(?:echo|printf)\b/;
export const SUBSTITUTION = /\$\(([^()]*)\)|`([^`]*)`/g;
export const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
export const GLOB_WILDCARD = /[*?[{]/;

const TOKEN_START = String.raw`\b(gh[pousr]_|github_pat_|sk-ant-[a-z0-9]*-?|sk-proj-|sk-|xai-|pplx-|vsp_|glpat-|xox[abprs]-|AKIA)`;

/**
 * Masks token-looking strings before a command reaches an audit line or an
 * approval summary.
 */
export const TOKEN_PATTERN = new RegExp(`${TOKEN_START}[A-Za-z0-9_-]{6,}`, 'g');

/** A token that a gate hook has masked. */
export const MASKED_TOKEN = new RegExp(String.raw`${TOKEN_START}\*{3}`);
