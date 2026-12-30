/** A token with a prefix that no JWT has, or a Telegram bot token, which has
 * none: it is the bot's id and 35 characters. */
const PREFIXED_TOKENS =
  /(?:vsp_[a-z]+_[a-z0-9]+_|hf_|gloas-|gh[pousr]_|github_pat_|glpat-|glptt-)[\w-]+|(?:sk|pplx)-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+|\d{8,12}:[\w-]{35}(?![\w-])/g;

/**
 * A JWT, or else the word that starts like one. No later `eyJ` in that word can
 * start one either, and trying each would take quadratic time.
 */
const JWT_OR_WORD = /eyJ[\w-]+(\.[\w-]+\.[\w-]+)?/g;

/**
 * Token formats known by their prefix: GitHub, Anthropic, OpenAI, Perplexity,
 * Slack, JWTs, and Telegram's. Searching a long text with it takes quadratic
 * time: `maskKnownTokens` does not.
 */
export const KNOWN_TOKENS = new RegExp(
  String.raw`(?:${PREFIXED_TOKENS.source}|eyJ[\w-]+\.[\w-]+\.[\w-]+)`,
  'g'
);

/**
 * @param {string} text - Diagnostic
 * @param {number} from - Where to search from
 * @returns {RegExpExecArray | null} The next token with a prefix
 */
const prefixedFrom = (text, from) => {
  PREFIXED_TOKENS.lastIndex = from;

  return PREFIXED_TOKENS.exec(text);
};

/**
 * @param {string} text - Diagnostic
 * @param {number} from - Where to search from
 * @returns {RegExpExecArray | null} The next JWT
 */
const jwtFrom = (text, from) => {
  JWT_OR_WORD.lastIndex = from;
  let match = JWT_OR_WORD.exec(text);
  while (match && !match[1]) {
    match = JWT_OR_WORD.exec(text);
  }

  return match;
};

/**
 * Masks what `KNOWN_TOKENS` matches, the leftmost first.
 *
 * @param {string} text - Diagnostic
 * @returns {string} Masked text
 */
export const maskKnownTokens = text => {
  let result = '';
  let done = 0;
  let prefixed = prefixedFrom(text, 0);
  let jwt = jwtFrom(text, 0);
  for (;;) {
    // One that began inside the last token is gone: search again behind it.
    if (prefixed && prefixed.index < done) {
      prefixed = prefixedFrom(text, done);
    }
    if (jwt && jwt.index < done) {
      jwt = jwtFrom(text, done);
    }
    const next =
      !jwt || (prefixed && prefixed.index < jwt.index) ? prefixed : jwt;
    if (!next) {
      return result + text.slice(done);
    }
    result += `${text.slice(done, next.index)}[redacted]`;
    done = next.index + next[0].length;
  }
};
