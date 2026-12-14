import { signal } from "@preact/signals";

/**
 * @typedef {object} Location
 * @property {string} path               e.g. `/jobs/j_123`
 * @property {URLSearchParams} query
 */

/** @returns {Location} */
function read() {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const [path = "/", search = ""] = raw.split("?");
  return { path: path.startsWith("/") ? path : `/${path}`, query: new URLSearchParams(search) };
}

/** Hash routing keeps every page on `/`, so reverse proxies and the CSP need no SPA fallback. */
export const location = signal(read());

window.addEventListener("hashchange", () => {
  location.value = read();
});

/**
 * @param {string} path
 * @param {{ replace?: boolean }} [options]
 */
export function navigate(path, options = {}) {
  const target = `#${path}`;
  if (options.replace) {
    window.history.replaceState(null, "", target);
    location.value = read();
  } else if (window.location.hash !== target) {
    window.location.hash = path;
  }
}

/**
 * Updates the query string of the current page without adding a history entry.
 * @param {Record<string, string | null | undefined>} values
 */
export function setQuery(values) {
  const { path, query } = location.value;
  const next = new URLSearchParams(query);
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || value === "") next.delete(key);
    else next.set(key, value);
  }
  const search = next.toString();
  navigate(search ? `${path}?${search}` : path, { replace: true });
}

/**
 * @param {string} pattern  e.g. `/jobs/:id`
 * @param {string} path
 * @returns {Record<string, string> | null}
 */
export function match(pattern, path) {
  const want = pattern.split("/").filter(Boolean);
  const have = path.split("/").filter(Boolean);
  if (want.length !== have.length) return null;
  /** @type {Record<string, string>} */
  const params = {};
  for (let i = 0; i < want.length; i++) {
    const segment = /** @type {string} */ (want[i]);
    const value = /** @type {string} */ (have[i]);
    if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(value);
    else if (segment !== value) return null;
  }
  return params;
}

/** @param {string} path */
export const href = (path) => `#${path}`;
