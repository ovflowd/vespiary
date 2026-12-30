/**
 * What the dashboard sends beside its session cookie. A cookie goes to every
 * port of the host name, so it counts only with what the page stores, which
 * stays with its own port.
 */
import { API_BASE } from './constants.mjs';
import { readPreference, writePreference } from './storage.mjs';

const KEY = 'vespiary.key';
const VIEW = 'vespiary.view';

/** For a browser that stores nothing: held until the page is left. */
const held = new Map();

/**
 * @param {string} name - Which key
 * @returns {string | null} It, as the latest sign-in in any tab left it
 */
const read = name => readPreference(name) ?? held.get(name) ?? null;

/**
 * Keeps the keys an answer that sets the session cookie carries.
 *
 * @param {Headers} headers - The answer's headers
 * @returns {void}
 */
export const keepKeys = headers => {
  for (const [name, header] of [
    [KEY, 'x-vespiary-key'],
    [VIEW, 'x-vespiary-view'],
  ]) {
    const value = headers.get(header);

    if (value) {
      held.set(name, value);
      writePreference(name, value);
    }
  }
};

/**
 * @returns {string | null} The key of this browser's sign-in
 */
export const pageKey = () => read(KEY);

/**
 * @returns {Record<string, string>} The headers of a request the page makes
 */
export const keyHeaders = () => {
  const key = read(KEY);

  return key ? { 'x-vespiary-key': key } : {};
};

/**
 * A WebSocket takes no headers, so the key goes as a subprotocol.
 *
 * @returns {string[]} The subprotocols the live socket offers
 */
export const liveProtocols = () => {
  const key = read(KEY);

  return key ? ['vespiary', `vespiary.key.${key}`] : ['vespiary'];
};

/**
 * An address the browser loads by itself, as a picture, a download or an
 * event stream, with the key that only reads.
 *
 * @param {string} path - Path below /api/v1
 * @returns {string} Its address, with `view`
 */
export const viewUrl = path => {
  const url = `${API_BASE}${path}`;
  const view = read(VIEW);

  return view
    ? `${url}${url.includes('?') ? '&' : '?'}view=${encodeURIComponent(view)}`
    : url;
};
