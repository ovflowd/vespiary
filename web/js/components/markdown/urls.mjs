import { MARKDOWN_LIMITS } from './limits.mjs';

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
  if (
    /^#(?:\/|%[\da-fA-F]{2}|[\p{L}\p{N}_-])/u.test(href) ||
    /^\/(?!\/)/.test(href)
  ) {
    return href;
  }
  if (!/^(?:https?:\/\/|mailto:)/i.test(href) || !URL.canParse(href)) {
    return null;
  }
  const url = new URL(href);
  return url.username || url.password ? null : url.href;
};

/**
 * Classifies Markdown images before any browser request is made.
 * @param {string} value - Image destination
 * @param {string} origin - Current origin
 * @returns {{ kind: 'local' | 'remote', src: string } | null} Its loading policy
 */
export const imageTarget = (value, origin) => {
  if (
    value.length <= MARKDOWN_LIMITS.dataImageChars &&
    /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(
      value
    )
  ) {
    return { kind: 'local', src: value };
  }
  const href = safeHref(value);
  if (!href || href.startsWith('#')) {
    return null;
  }
  const url = new URL(href, origin);
  if (
    url.origin === origin &&
    /^\/api\/v1\/jobs\/[\w-]+\/artifacts\/[\w./-]+$/.test(url.pathname)
  ) {
    return { kind: 'local', src: url.href };
  }
  return url.origin !== origin && url.protocol === 'https:'
    ? { kind: 'remote', src: url.href }
    : null;
};
