/** A URL's `user:password@`, and its query and fragment. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#]\S*/gi;
const HEADER =
  /\b(x-api-key|api-key|authorization|cookie)[ \t]*:[ \t]*((?:bearer|basic|token)[ \t]+)?[^\r\n]*/gi;
const JSON_SECRET =
  /("(?:[^"\\]|\\.)*(?:password|passwd|secret|token|credential|api[_-]?key|authorization|cookie)(?:[^"\\]|\\.)*"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|[^\s,}\]]+)/gi;
const BEARER = /\b(bearer|basic)\s+[\w.~+/=-]+/gi;

/** `token <value>`, as GitHub's authorization header has it. */
const TOKEN_HEADER = /\b(token|authorization)\s+[\w.~+/-][\w.~+/=-]{7,}/gi;

/** `NAME=value` where the name looks like a credential's. */
const SECRET_ASSIGNMENT =
  /\b(\w*(?:token|secret|key|password|passwd|credential|authorization|cookie)\w*)\s*=\s*(?:"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|[^\s&;,]+)/gi;

/** A Telegram bot token in a URL path. */
const TELEGRAM_BOT = /\/bot\d+:[\w-]+/g;

/** Token formats known by their prefix: GitHub, Anthropic, OpenAI, Slack, JWTs. */
const KNOWN_TOKENS =
  /\b(?:vsp_[a-z]+_[a-z0-9]+_[\w-]+|(?:gh[pousr]_|github_pat_)\w+|sk-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;

/**
 * A string with credentials in URLs, authorization headers, credential-like
 * assignments and known token formats taken out, and clipped.
 *
 * @param {string} text - The text
 * @param {number} [max] - Its longest length
 * @returns {string} The clean text
 */
export const scrubText = (text, max = Infinity) => {
  const clean = text
    .replaceAll(JSON_SECRET, '$1"[redacted]"')
    .replaceAll(SECRET_ASSIGNMENT, '$1=[redacted]')
    .replaceAll(HEADER, '$1: $2[redacted]')
    .replaceAll(URL_USERINFO, '$1')
    .replaceAll(URL_QUERY, '$1')
    .replaceAll(TELEGRAM_BOT, '/bot[redacted]')
    .replaceAll(KNOWN_TOKENS, '[redacted]')
    .replaceAll(BEARER, '$1 [redacted]')
    .replaceAll(TOKEN_HEADER, '$1 [redacted]');

  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/**
 * Scrubs nested JSON without truncating approval details.
 * @param {unknown} value - JSON input
 * @returns {unknown} Clean data
 */
export const scrubValue = value => {
  if (typeof value === 'string') {
    return scrubText(value);
  }
  if (Array.isArray(value)) {
    return value.map(scrubValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        scrubText(key),
        /password|passwd|secret|token|credential|api[_-]?key|authorization|cookie/i.test(
          key
        )
          ? '[redacted]'
          : scrubValue(item),
      ])
    );
  }
  return value;
};
