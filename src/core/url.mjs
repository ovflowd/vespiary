/**
 * Strip credentials from a URL or URLs embedded in diagnostics. Match the
 * last @ in each authority even if a malformed host prevents URL parsing.
 * Cross a space only when the next token contains an authority @.
 *
 * @param {string} text - Source URL or message
 * @returns {string} Text without URL userinfo
 */
export const redactUserinfo = text =>
  text.replaceAll(
    /\b([a-z][a-z0-9+.-]*:\/\/)((?:[^\s/?#]|[ \t]+(?=[^\s/?#]*@))*@[^\s/?#]*)/gi,
    (authority, scheme, rest) => {
      const url = URL.parse(authority);
      if (url?.host && !rest.includes('\\')) {
        return scheme + url.host;
      }
      return scheme + rest.slice(rest.lastIndexOf('@') + 1);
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
