/**
 * What a CLI says when its provider refuses the login. An account counts as
 * signed out until somebody signs in again, so a 403, which can also be a refused
 * model or region, and a text that only quotes another service must not match.
 */

/** @typedef {{error?:string|null,isError?:boolean,resultText?:string|null,stderr?:string}} Said - A failed run's own error event, its result and its diagnostics */

/** In an error event of the CLI's own, which no tool writes. */
const REPORTED =
  /\b(?:HTTP|status|error)(?: code)?\s*[:=]?\s*401\b|\b401 unauthori[sz]ed\b|\bauthentication[ _](?:error|failed|required)\b|\b(?:invalid|incorrect) (?:x-)?api[ -]key\b|\bnot (?:logged|signed) in\b|\b(?:oauth|access|refresh) token (?:has |was |is )?(?:been )?(?:expired|revoked|invalid)\b|\byour access token could not be refreshed\b/i;

/**
 * A CLI's wording where its own message starts. Anywhere else in a result or on
 * stderr it can quote another service.
 * @type {Partial<Record<string,RegExp>>}
 */
const OPENING = {
  claude:
    /^\s*(?:\[?error\]?:? )?(?:Failed to authenticate[.:]|(?:Login|Session) expired\b.*(?:\/login\b|\bsign in again\b)|(?:Please run \/login · )?API Error: 401\b|(?:Not logged in|Invalid API key|OAuth token (?:(?:has )?expired|(?:has been )?revoked))[ ·.:–-]+(?:(?:please )?run \/(?:login|status)|sign in again|fix external api key)\b)/i,
  // Its log puts a time, a level and a module in front.
  codex:
    /^\s*(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:(?:ERROR|WARN)\s+[\w:]+:\s+|(?:stream )?error:\s+|failed to [\w ]+:\s+)*(?:incorrect api key provided\b.*platform\.openai\.com|unexpected status 401\b.*(?:api\.openai\.com|chatgpt\.com\/backend-api\/codex)|your access token could not be refreshed because your refresh token (?:was already used|was revoked|has expired))/i,
  copilot:
    /^\s*(?:\[?error\]?:? )?(?:not logged in to github copilot|github copilot authentication failed)\b/i,
};

/**
 * @param {string|null|undefined} text - One message
 * @param {RegExp|undefined} pattern - The wording to look for
 * @returns {boolean}
 * Whether the text matches a login refusal without a generic 403.
 */
const says = (text, pattern) =>
  Boolean(text && pattern?.test(text) && !/\b403\b/.test(text));

/**
 * @param {string} provider - Agent CLI
 * @param {string} line - One line of what it said
 * @returns {boolean} Whether it names a refused login
 */
export const namesRefusal = (provider, line) =>
  says(line, REPORTED) || says(line, OPENING[provider]);

/**
 * Whether the provider refused the login of a failed run. Claude Code ends such
 * a run with a result instead of an error event.
 * @param {string} provider - Agent CLI
 * @param {Said} said - What the run said
 * @returns {boolean}
 * Whether the run contains positive evidence of a rejected login.
 */
export const refusedSignIn = (
  provider,
  { error, isError, resultText, stderr }
) => {
  const opening = OPENING[provider];
  return (
    says(error, REPORTED) ||
    says(error, opening) ||
    (provider === 'claude' && isError === true && says(resultText, opening)) ||
    Boolean(stderr?.split('\n').some(line => says(line, opening)))
  );
};
