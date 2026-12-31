import { cutText } from './cut.mjs';

/** The longest string a recorded entry keeps. */
const MAX_LOG_TEXT = 300;

/** A URL's `user:password@`, and its query and fragment. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]+@/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s?#]+)[?#]\S*/gi;
const SECRET_HEADER =
  /\b((?:[\w-]+-)?(?:token|api-key|auth-key))\s*:\s*[^\r\n]+/gi;
const BEARER = /\b(bearer|basic)\s+[\w.~+/=-]+/gi;

/** `token <value>`, as GitHub's authorization header has it. */
const TOKEN_HEADER = /\b(token)\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}/gi;

/** `NAME=value` where the name looks like a credential's. An opening quote
 * with no closing quote can still have spaces and line breaks in its value. */
const SECRET_ASSIGNMENT =
  /\b([\w-]{0,80}(?:token|secret|key|password|passwd|credential)[\w-]{0,80})["']?\s*[:=]\s*(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|[^\s&;,]+)/gi;

/** A Telegram bot token in a URL path. */
const TELEGRAM_BOT = /\/bot\d+:[\w-]+/g;

/** Token formats known by their prefix, including Vespiary bearer tokens. */
const KNOWN_TOKENS =
  /\b(?:(?:vsp_[a-z]+_[a-z0-9]+_|gh[pousr]_|github_pat_|glpat-|gloas-|hf_)[\w-]+|(?:sk|pplx)-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;

/**
 * A string with credentials in URLs, authorization headers, credential-like
 * assignments and known token formats taken out, and clipped.
 *
 * @param {string} text - The text
 * @param {number} [max] - Its longest length
 * @returns {string} The clean text
 */
export const scrubText = (text, max = MAX_LOG_TEXT) => {
  const clean = text
    .replaceAll(
      /\b(authorization|cookie)["']?[ \t]*:[^\r\n]*/gi,
      '$1: [redacted]'
    )
    .replaceAll(/\b((?:__Host-)?vsp_session)\s*=\s*[^;\s]+/gi, '$1=[redacted]')
    .replaceAll(URL_USERINFO, '$1')
    .replaceAll(URL_QUERY, '$1')
    .replaceAll(TELEGRAM_BOT, '/bot[redacted]')
    .replaceAll(KNOWN_TOKENS, '[redacted]')
    .replaceAll(SECRET_HEADER, '$1: [redacted]')
    .replaceAll(BEARER, '$1 [redacted]')
    .replaceAll(TOKEN_HEADER, '$1 [redacted]')
    .replaceAll(SECRET_ASSIGNMENT, '$1=[redacted]');

  return cutText(clean, max);
};
