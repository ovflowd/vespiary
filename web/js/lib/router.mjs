import { signal } from '@preact/signals';

/**
 * @typedef {object} Route
 * @property {string} path - e.g. `/jobs/j_123`
 * @property {URLSearchParams} query - The query string after the path
 * @property {boolean} [keepFocus] - Set by a move that stays on the page,
 * such as to another of its tabs kept in the path: the shell leaves focus
 * where it is instead of moving it to the page heading
 */

/**
 * The page the URL hash points at.
 *
 * @returns {Route} Path and query of the current hash
 */
const read = () => {
  const raw = globalThis.window?.location.hash.replace(/^#/, '') || '/';
  const separator = raw.indexOf('?');
  const path = separator === -1 ? raw : raw.slice(0, separator);
  const search = separator === -1 ? '' : raw.slice(separator);

  return {
    path: path.startsWith('/') ? path : `/${path}`,
    query: new URLSearchParams(search),
  };
};

/**
 * Hash routing keeps every page on `/`, so reverse proxies and the CSP need no
 * SPA fallback.
 */
export const location = signal(read());

globalThis.window?.addEventListener('hashchange', () => {
  location.value = read();
});

/**
 * Goes to another page of the dashboard.
 *
 * @param {string} path - Target path, query included
 * @param {{ replace?: boolean, keepFocus?: boolean }} [options] - `replace`
 * swaps the history entry instead of adding one; `keepFocus`, with `replace`,
 * says the page stays, so focus stays where it is
 * @returns {void}
 */
export const navigate = (path, options = {}) => {
  const target = `#${path}`;
  if (options.replace) {
    window.history.replaceState(null, '', target);
    location.value = { ...read(), keepFocus: options.keepFocus === true };
  } else if (window.location.hash !== target) {
    window.location.hash = path;
  }
};

/**
 * Updates the query string of the current page without adding a history entry.
 *
 * @param {Record<string, string | null | undefined>} values - Parameters to
 * set; empty values remove them
 * @returns {void}
 */
export const setQuery = values => {
  const { path, query } = location.value;
  const next = new URLSearchParams(query);
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || value === '') {
      next.delete(key);
    } else {
      next.set(key, value);
    }
  }

  const search = next.toString();
  navigate(search ? `${path}?${search}` : path, { replace: true });
};

/**
 * Matches a path against a route pattern.
 *
 * @param {string} pattern - e.g. `/jobs/:id`
 * @param {string} path - The path to match
 * @returns {Record<string, string> | null} The decoded parameters, or null when
 * the path does not match or a parameter is not valid percent-encoding
 */
export const match = (pattern, path) => {
  const want = pattern.split('/').filter(Boolean);
  const have = path.split('/').filter(Boolean);
  if (want.length !== have.length) {
    return null;
  }

  /** @type {Record<string, string>} */
  const params = {};
  for (const [index, segment] of want.entries()) {
    const value = /** @type {string} */ (have[index]);
    if (segment.startsWith(':')) {
      try {
        params[segment.slice(1)] = decodeURIComponent(value);
      } catch {
        // A malformed escape such as `%E0` names no page: "Not found".
        return null;
      }
    } else if (segment !== value) {
      return null;
    }
  }

  return params;
};

/**
 * The link target of a dashboard page.
 *
 * @param {string} path - Path of the page, query included
 * @returns {string} The hash URL
 */
export const href = path => `#${path}`;

/**
 * The path of a job's page.
 *
 * @param {string} id - The job's id
 * @returns {string} The path, with the id encoded
 */
export const jobPath = id => `/jobs/${encodeURIComponent(id)}`;
