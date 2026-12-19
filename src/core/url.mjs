/**
 * Strip credentials from a URL or URLs embedded in diagnostics. Match the
 * last @ in each authority even if a malformed host prevents URL parsing.
 * Only cross line breaks after a password delimiter so an email on the
 * next line does not turn a bare host into userinfo.
 *
 * @param {string} text - Source URL or message
 * @returns {string} Text without URL userinfo
 */
export const redactUserinfo = text =>
  text.replaceAll(
    /\b([a-z][a-z0-9+.-]*:\/\/)((?:[^:\r\n\u2028\u2029/?#]*:[^/?#]*|[^\r\n\u2028\u2029/?#]*)@[^\s/?#]*)/gi,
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
