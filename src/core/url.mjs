/**
 * Strip credentials from a URL or URLs embedded in diagnostics. Match the
 * last @ in each authority even if a malformed host prevents URL parsing.
 *
 * @param {string} text - Source URL or message
 * @returns {string} Text without URL userinfo
 */
export const redactUserinfo = text =>
  text.replaceAll(
    // Start once per run of scheme characters, then scan only to /, ? or #.
    /(?<![a-z0-9+.-])([a-z0-9+.-]+:\/\/)[^/?#]*@([^\s/?#@]*)/gi,
    (authority, scheme, host) => {
      const start = scheme.search(/\b[a-z]/i);
      if (start < 0) {
        return authority;
      }
      const url = URL.parse(authority.slice(start));
      if (url?.host && !authority.includes('\\')) {
        return scheme + url.host;
      }
      return scheme + host;
    }
  );

/**
 * Parse a standalone URL first, including unescaped spaces in legacy logins.
 * @param {string} source - A URL or a local path
 * @returns {string} Source without embedded credentials
 */
export const redactUrl = source => {
  const url = URL.parse(source);
  if (!url || (!url.username && !url.password)) {
    return redactUserinfo(source);
  }
  url.username = '';
  url.password = '';
  return url.href;
};

/** What makes clients read one address in different ways. */
const ODD_ADDRESS = /[\\\s\p{Cc}]/u;

/**
 * An address as a client that parses it reads it, without its login, query and
 * fragment, for a person who is told where a credential goes. No host is ever
 * masked, whatever it looks like. One with a backslash, a blank or a control
 * character stays as stored, its control characters spelled out.
 * @param {string} value - A URL or a host
 * @returns {string} The URL, or the value as it is where it names no host
 */
export const shownAddress = value => {
  // Git and `fetch` do not agree on which host such a value names.
  if (ODD_ADDRESS.test(value)) {
    return value.replaceAll(
      /\p{Cc}/gu,
      character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`
    );
  }

  const url = URL.parse(value);
  if (!url?.host) {
    return value;
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.pathname === '/' ? url.href.slice(0, -1) : url.href;
};
