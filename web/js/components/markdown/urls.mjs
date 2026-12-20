/**
 * Canonicalizes a link without giving untrusted input access to browser schemes.
 * @param {string} value - Parsed destination
 * @returns {string | null} The permitted destination
 */
export const safeHref = value => {
  const href = value.trim();
  if (!href || /[\s\\\p{Cc}\p{Cf}]/u.test(href)) {
    return null;
  }
  if (href.startsWith('#/')) {
    return href;
  }
  if (href.startsWith('/#/')) {
    return href.slice(1);
  }
  if (!/^(?:https?:\/\/|mailto:)/i.test(href) || !URL.canParse(href)) {
    return null;
  }
  const url = new URL(href);
  return url.username || url.password ? null : url.href;
};

/**
 * Allows images to open as user-activated web links.
 * @param {string} value - Image destination
 * @returns {string | null} The permitted destination
 */
export const imageTarget = value =>
  /^https?:\/\//i.test(value.trim()) ? safeHref(value) : null;
