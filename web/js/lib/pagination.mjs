import { location } from './router.mjs';
import { readPreference } from './storage.mjs';

export const sizes = [10, 25, 50, 100];

const DEFAULT_SIZE = 50;

/**
 * A single page needs no pager, unless a larger page size is what hides the
 * other pages: the size selector then has to stay.
 *
 * @param {number} total - Matching rows
 * @param {number} size - Rows per page
 * @param {boolean} resized - Whether the user chose a page size
 * @returns {boolean} Whether all records fit on one page without hiding a meaningful page-size choice.
 */
export const onePage = (total, size, resized) =>
  total <= size &&
  (resized ? !sizes.some(n => n < total) : total <= DEFAULT_SIZE);

/**
 * @param {string} prefix - Distinguishes lists sharing a route
 * @returns {string} The saved page-size key for this table and tab.
 */
export const storageKey = prefix => {
  const { path, query } = location.value;
  const table = path.startsWith('/requests/') ? '/requests' : path;
  const tab = table === '/security' ? (query.get('tab') ?? 'sessions') : '';
  return `vespiary.rows.${table}.${tab}.${prefix}`;
};

/**
 * @param {URLSearchParams} query - Applied filters
 * @param {string} [prefix] - Query key prefix
 * @param {number} [preset] - Rows per page of a table that starts with fewer
 * @returns {{ page: number; size: number; offset: number }} The current page number, row limit, and offset.
 */
export const readPage = (query, prefix = '', preset = DEFAULT_SIZE) => {
  // Older links used numeric size. The model catalogue uses named download sizes.
  const legacy = Number(query.get(`${prefix}size`));
  const size = Number(
    query.get(`${prefix}rows`) ??
      (sizes.includes(legacy) ? legacy : readPreference(storageKey(prefix)))
  );
  const page = Number(query.get(`${prefix}page`));
  const limit = sizes.includes(size) ? size : preset;
  const current =
    Number.isInteger(page) && page > 0 && page <= 21474836 ? page : 1;
  return { page: current, size: limit, offset: (current - 1) * limit };
};

/**
 * @param {URLSearchParams} query - Applied filters
 * @param {number} page - Page number
 * @param {number} size - Rows per page
 * @param {string} [prefix] - Query key prefix
 * @returns {URLSearchParams} The query parameters with the requested page and size.
 */
export const pageQuery = (query, page, size, prefix = '') => {
  const next = new URLSearchParams(query);
  next.set(`${prefix}page`, String(page));
  if (sizes.includes(Number(next.get(`${prefix}size`)))) {
    next.delete(`${prefix}size`);
  }
  next.set(`${prefix}rows`, String(size));
  return next;
};

/**
 * Keep both endpoints and spend at most five slots on gaps and neighbours.
 * @param {number} page - Current page
 * @param {number} last - Number of pages
 * @returns {(string | number)[]} Visible page numbers and ellipses for omitted ranges.
 */
export const pageRange = (page, last) => {
  if (last <= 7) {
    return Array.from({ length: last }, (_, i) => i + 1);
  }
  if (page <= 4) {
    return [1, 2, 3, 4, 5, '…', last];
  }
  if (page >= last - 3) {
    return [1, '…', last - 4, last - 3, last - 2, last - 1, last];
  }
  return [1, '…', page - 1, page, page + 1, '…', last];
};

/**
 * @param {string} key - Navigation key
 * @param {number} index - Focused button in the enabled, visible set
 * @param {number[]} pages - Indices of numbered buttons
 * @param {number} count - Enabled, visible buttons
 * @returns {number | undefined} The focus target for the navigation key, or undefined when it is unhandled.
 */
export const focusIndex = (key, index, pages, count) => {
  switch (key) {
    case 'Home':
      return pages[0] ?? 0;
    case 'End':
      return pages.at(-1) ?? count - 1;
    case 'ArrowLeft':
      return Math.max(0, index - 1);
    case 'ArrowRight':
      return Math.min(count - 1, index + 1);
    default:
      return undefined;
  }
};
