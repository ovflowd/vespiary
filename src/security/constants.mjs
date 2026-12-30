/**
 * The gate's config file under `$VESPIARY_HOME`, read by every hook process.
 */
export const GATE_CONFIG_FILE = 'gate.json';

/**
 * The gate's audit log under the logs directory, one JSON line per decision.
 */
export const GATE_AUDIT_FILE = 'gate-audit.jsonl';

/** The Claude Code tools the PreToolUse hook is installed for. */
export const GATE_MATCHER =
  'Bash|Monitor|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob';

/** How long an approval waits for a human when the settings say nothing. */
export const DEFAULT_APPROVAL_TIMEOUT_SEC = 600;

/**
 * The shortest wait the approvals API takes. The settings allow a shorter one,
 * and hooks that read it would drop the whole gate config.
 */
export const MIN_APPROVAL_TIMEOUT_SEC = 5;

/**
 * The most an approval request shows of a command; a longer one is denied,
 * never shown cut.
 */
export const MAX_APPROVAL_COMMAND = 2000;

/**
 * The most an approval request holds of what a file edit changes, as JSON; a
 * longer one is denied, never shown cut.
 */
export const MAX_APPROVAL_CHANGE = 16_000;

/**
 * The part of a command an approval summary shows; the detail carries all of
 * it.
 */
export const SUMMARY_COMMAND = 300;

/** The part of a command an audit line keeps. */
export const AUDIT_COMMAND_CHARS = 300;

/** The part of an unparseable hook input an audit line keeps. */
export const AUDIT_INPUT_CHARS = 200;

/** How long a hook waits for the daemon to take an audit entry. */
export const AUDIT_REPORT_TIMEOUT_MS = 5000;

/** The audit lines the API returns by default, and at most. */
export const AUDIT_TAIL_DEFAULT = 200;
export const AUDIT_TAIL_MAX = 5000;

/**
 * Slack on top of an approval's own timeout: the server holds the request until
 * the decision or the expiry.
 */
export const APPROVAL_WAIT_SLACK_SEC = 30;

/**
 * Slack Claude Code gives the hook on top of the approval wait before it counts
 * the hook as hung.
 */
export const HOOK_TIMEOUT_SLACK_SEC = 60;

/**
 * Tools whose `command` runs in a shell: Monitor runs it in the background,
 * PowerShell on Windows or with pwsh.
 */
export const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);

/** Tools that write the file they name. `editChange` must know each. */
export { EDIT_TOOLS } from '#web/lib/file-edits.mjs';

/** Tools that read the file they name, or the files under it. */
export const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

/** Tools that walk a directory tree. */
export const SEARCH_TOOLS = new Set(['Grep', 'Glob']);

/** Where the signer runs and keeps its key, unless told otherwise. */
export const SIGNER_DEFAULTS = Object.freeze({
  user: 'vespiary-signer',
  keyDir: '/var/lib/vespiary-signer',
  socket: '/run/vespiary-signer/sign.sock',
});

/** How every SSH signature starts: a reply without it is not one. */
export const SIGNATURE_PREFIX = '-----BEGIN SSH SIGNATURE-----';

/** The largest buffer the signer signs (a commit or tag object). */
export const MAX_SIGN_BYTES = 20_000_000;

/**
 * How long one signature may take, and how long a client waits on top of that
 * for the round trip.
 */
export const SIGN_TIMEOUT_MS = 30_000;
export const SIGN_CLIENT_SLACK_MS = 5000;

/** Signatures in flight at once; more connections are closed unanswered. */
export const MAX_CONCURRENT_SIGNS = 4;

/**
 * The signer socket's mode: read and write for the owner and the daemon's
 * group.
 */
export const SIGNER_SOCKET_MODE = 0o660;

/** The namespace every signature is made in: a client cannot pick another. */
export const SIGN_NAMESPACE = 'git';

/** The most read of a public key file. */
export const MAX_PUBLIC_KEY_BYTES = 16 * 1024;

/** Plain system account names, the only ones a rendered unit accepts. */
export const ACCOUNT_NAME = /^[a-z_][a-z0-9_-]*$/;
