import { MINUTE_MS } from '#core/constants.mjs';
/** @import { KeyCheck } from './types.d.ts' */

/** @typedef {KeyCheck & {errors?: Partial<Record<number, string>>}} ProviderKeyCheck */

/** How long a `--version`, `--help` or login status probe may run. */
export const DETECT_TIMEOUT_MS = 15_000;

/** How long `createDetector` reuses a provider's detection result. */
export const DETECT_CACHE_TTL_MS = 10 * MINUTE_MS;

/**
 * How long a non-admin `?refresh=1` still gets the cached login status: a
 * refresh probes each login account's home, so a viewer may not set that off
 * on every request.
 */
export const DETECT_REFRESH_FLOOR_MS = 30_000;

/** How long an API key check against a provider's model list may take. */
export const KEY_CHECK_TIMEOUT_MS = 15_000;

/** Longest detail line taken from a CLI's output. */
export const MAX_DETAIL_LENGTH = 300;

export const VERSION_PATTERN = /\d+\.\d+\.\d+(?:[-+.][\w.]+)?/;

/** Account ids that are safe as a directory name under VESPIARY_HOME. */
export const ACCOUNT_ID_PATTERN = /^[a-z]+_[0-9a-z]+$/;

export const ACCOUNT_HOME_MODE = 0o700;

/** Config files that carry a token or a prompt. */
export const PRIVATE_FILE_MODE = 0o600;

export const CLAUDE_OAUTH_TOKEN_PREFIX = 'sk-ant-oat';

/**
 * Generic idle-detection hints for TUIs that show "esc to interrupt" while
 * working. The dialog row matches a numbered choice with the cursor on any
 * option, since some dialogs focus "No" (Claude Code's API key prompt does).
 */
export const COMMON_BUSY = Object.freeze([
  /esc to interrupt/i,
  /esc to cancel/i,
]);

export const COMMON_DIALOG = Object.freeze([
  /Do you want to proceed\?/,
  /❯\s*\d+\.\s*(Yes|No)\b/,
  /\(y\/n\)/i,
  /Allow this/i,
]);

/**
 * Headers for an OpenAI-style API key check.
 *
 * @param {string} key - The API key to check
 * @returns {Record<string, string>} The bearer authorization header
 */
const bearerHeaders = key => ({ authorization: `Bearer ${key}` });

/**
 * Headers for an Anthropic API key check.
 *
 * @param {string} key - The API key to check
 * @returns {Record<string, string>} The key and API version headers
 */
const anthropicHeaders = key => ({
  'x-api-key': key,
  'anthropic-version': '2023-06-01',
});

/**
 * Model-list endpoints per provider: cheap, authenticated, and they spend no
 * tokens.
 *
 * @type {Readonly<Record<string, ProviderKeyCheck>>}
 */
export const KEY_CHECKS = Object.freeze({
  claude: {
    url: 'https://api.anthropic.com/v1/models',
    headers: anthropicHeaders,
  },
  codex: { url: 'https://api.openai.com/v1/models', headers: bearerHeaders },
  grok: { url: 'https://api.x.ai/v1/models', headers: bearerHeaders },
  copilot: { url: 'https://api.github.com/user', headers: bearerHeaders },
  perplexity: {
    url: 'https://api.perplexity.ai/v1/models',
    headers: bearerHeaders,
    errors: {
      401: 'Perplexity rejected the API key (HTTP 401). Check that it is active in your API project.',
      402: 'Perplexity requires API credits (HTTP 402). Check your project billing in the API Console.',
      403: 'Perplexity denied access (HTTP 403). Check your API key and project permissions.',
      429: 'Perplexity rate limit reached (HTTP 429). Try again later.',
    },
  },
});

/**
 * Claude Code's names for its subscription windows (`rateLimitType` in a
 * `rate_limit_event`, the keys of the status line's `rate_limits`) and what
 * Vespiary calls them. `overage` is paid extra usage, not a limit.
 */
export const CLAUDE_WINDOW_KINDS = Object.freeze(
  /** @type {Record<string, { kind: string, minutes: number }>} */ ({
    five_hour: { kind: 'session', minutes: 300 },
    seven_day: { kind: 'weekly', minutes: 10_080 },
    seven_day_opus: { kind: 'weekly_opus', minutes: 10_080 },
    seven_day_sonnet: { kind: 'weekly_sonnet', minutes: 10_080 },
  })
);

/**
 * Claude Code's `overageStatus` values under which paid extra usage still
 * serves requests once a window is used up.
 */
export const CLAUDE_OVERAGE_ALLOWED = new Set(['allowed', 'allowed_warning']);

/** A Codex window up to this long is the session window. */
export const SESSION_WINDOW_MAX_MINUTES = 24 * 60;

/** A Codex window at least this long is the weekly one. */
export const WEEKLY_WINDOW_MIN_MINUTES = 6 * 24 * 60;

/** Codex's session logs, inside CODEX_HOME. */
export const CODEX_SESSIONS_DIR = 'sessions';

/**
 * How much of Codex's session logs is read for the newest windows: the newest
 * day folders, the newest logs of each, and the end of the newest log.
 */
export const CODEX_WINDOW_SCAN = Object.freeze({
  days: 2,
  files: 20,
  bytes: 512 * 1024,
});

/**
 * Two reports of a window whose resets are closer than this describe the same
 * window (Claude Code rounds its resets to the second, Codex counts them down).
 */
export const SAME_RESET_MS = MINUTE_MS;

/**
 * How long a guided sign-in may wait for its person. Codex's device codes
 * expire after 15 minutes, so a longer wait would only show a dead code.
 */
export const LOGIN_TIMEOUT_MS = 15 * MINUTE_MS;

/** How often a sign-in's output is read. */
export const LOGIN_POLL_MS = 500;

/** How long a finished sign-in stays readable, so a client sees its result. */
export const LOGIN_RETAIN_MS = 10 * MINUTE_MS;

/** The most accounts of its primary a node may report with a heartbeat. */
export const MAX_NODE_LOGINS = 500;

/** Sign-ins that may run at once on a node, each a CLI process. */
export const LOGIN_MAX_ACTIVE = 4;

/** Most output kept of a sign-in's CLI; the links and codes come early. */
export const LOGIN_OUTPUT_MAX_CHARS = 64 * 1024;

/**
 * Where each agent CLI keeps settings and logins below HOME. Named in full,
 * because a CLI prefers its variable and one from outside would lead it away.
 * The XDG ones are left alone: a check that needs what setup installed gets
 * there with another HOME, which they would override.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CONFIG_FOLDERS = Object.freeze({
  CLAUDE_CONFIG_DIR: '.claude',
  CODEX_HOME: '.codex',
  COPILOT_HOME: '.copilot',
  GROK_HOME: '.grok',
  OPENCODE_CONFIG_DIR: '.opencode',
});

/** Largest login file read or written. */
export const LOGIN_FILE_MAX_BYTES = 1024 * 1024;

/** Longest verification link taken from a CLI's output. */
export const LOGIN_URL_MAX_LENGTH = 4096;

/** tmux socket of sign-ins, apart from the orchestrator's. */
export const LOGIN_TMUX_SOCKET = 'vespiary-login';

/**
 * Columns of a sign-in's tmux window: wide enough that a TUI never wraps an
 * OAuth link, whose wrapped pieces could not be told from other text.
 */
export const LOGIN_TMUX_WIDTH = 2000;

export const LOGIN_TMUX_HEIGHT = 50;

/** Lines of a sign-in's tmux history read each time. */
export const LOGIN_TMUX_LINES = 500;

/** How long stopping a sign-in's CLI may take before it is killed. */
export const LOGIN_STOP_GRACE_MS = 2_000;

/**
 * @param {string} provider - Provider id
 * @param {string} authKind - Account authentication method
 * @returns {string|null} Guidance for unsupported methods
 */
export const accountAuthError = (provider, authKind) =>
  provider === 'perplexity' && authKind !== 'api_key'
    ? 'Perplexity requires a project API key from the API Console.'
    : null;

/** Claim namespace in a Codex login token. */
export const CODEX_CLAIMS = 'https://api.openai.com/auth';
