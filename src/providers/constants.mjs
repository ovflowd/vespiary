/** @import { KeyCheck } from './types.d.ts' */

/** How long a `--version`, `--help` or login status probe may run. */
export const DETECT_TIMEOUT_MS = 15_000;

/** How long `createDetector` reuses a provider's detection result. */
export const DETECT_CACHE_TTL_MS = 10 * 60_000;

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
 * @type {Readonly<Record<string, KeyCheck>>}
 */
export const KEY_CHECKS = Object.freeze({
  claude: {
    url: 'https://api.anthropic.com/v1/models',
    headers: anthropicHeaders,
  },
  codex: { url: 'https://api.openai.com/v1/models', headers: bearerHeaders },
  grok: { url: 'https://api.x.ai/v1/models', headers: bearerHeaders },
  perplexity: {
    url: 'https://api.perplexity.ai/v1/models',
    headers: bearerHeaders,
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
export const SAME_RESET_MS = 60_000;
