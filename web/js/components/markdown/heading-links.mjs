const lineParam = 'md-v2';
const legacyParam = 'md';

/**
 * Reads a route's heading link for the given document.
 * @param {URLSearchParams} query - Current route parameters
 * @param {string} anchorPrefix - Stable document namespace
 * @returns {{ id: string, legacy: boolean } | null} Requested heading
 */
export const headingTarget = (query, anchorPrefix) => {
  const line = query.get(lineParam);
  const id = line ?? query.get(legacyParam);
  const prefix = `md-${anchorPrefix}-${line === null ? '' : 'heading-'}`;
  return id?.startsWith(prefix) ? { id, legacy: line === null } : null;
};

/**
 * Preserves the dashboard route and writes a versioned heading link.
 * @param {string} id - The target element ID
 * @returns {string} The URL to copy
 */
export const sectionUrl = id => {
  const url = new URL(window.location.href);
  const [path, query] = url.hash.split('?');
  const next = new URLSearchParams(query);
  next.delete(legacyParam);
  next.set(lineParam, id);
  url.hash = `${path}?${next}`;
  return url.href;
};
