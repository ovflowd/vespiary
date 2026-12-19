/**
 * Strip credentials from a URL or URLs embedded in diagnostics. Match the
 * last @ in each authority even if a malformed host prevents URL parsing.
 *
 * @param {string} text - Source URL or message
 * @returns {string} Text without URL userinfo
 */
export const redactUserinfo = text =>
  text.replaceAll(
    /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#]{0,511}@([^\s/?#@]*)/gi,
    (authority, scheme, host) => {
      const url = URL.parse(authority);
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
