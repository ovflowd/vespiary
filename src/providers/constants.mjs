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
