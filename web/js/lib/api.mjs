import { API_BASE } from './constants.mjs';
import { keepKeys, keyHeaders } from './page-key.mjs';
import { LiveSocket } from './socket.mjs';
import { askConfirmation } from './sudo.mjs';
import {
  connectionKind,
  settingsConnections,
  settingsTerms,
} from './terms.mjs';

/** @import { LiveStream, RequestOptions } from '../types.d.ts' */
/**
 * `file` answers `{ blob, name }`: a file to save, not text.
 *
 * @typedef {RequestOptions & { file?: boolean }} Options
 */

/** An error answer of the API, or the daemon being unreachable (`status` 0). */
export class ApiError extends Error {
  /**
   * Creates an error from an API answer.
   *
   * @param {number} status - HTTP status, 0 when the request never got an
   * answer
   * @param {string} code - Stable error code, e.g. `E_INVALID`
   * @param {string} message - Human-readable message
   * @param {{ details?: unknown, cause?: unknown, retryAfterSec?: number }} [extra] - Validation
   * issues, the underlying error and when to ask again
   */
  constructor(status, code, message, extra = {}) {
    super(message, { cause: extra.cause });
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = extra.details;
    this.retryAfterSec = extra.retryAfterSec ?? 0;
  }
}

/** @type {Set<() => void>} */
const unauthenticatedListeners = new Set();

/** Tells whoever watches the session that it may be over. */
const noteUnauthenticated = () => {
  for (const listener of unauthenticatedListeners) {
    listener();
  }
};

const live = new LiveSocket(noteUnauthenticated);

/**
 * Registers a callback for every 401 answer (session expired or revoked
 * elsewhere), and for when the live socket may have been refused for it.
 *
 * @param {() => void} listener - Called without arguments
 * @returns {() => boolean} Removes the listener again
 */
export const onUnauthenticated = listener => {
  unauthenticatedListeners.add(listener);

  return () => unauthenticatedListeners.delete(listener);
};

/**
 * Turns zod issues from an E_INVALID response into
 * `{ "path.to.field": "message" }` for inline form errors.
 *
 * @param {unknown} details - The `details` of an ApiError
 * @returns {Record<string, string>} The first message per field path
 */
export const fieldErrors = details => {
  /** @type {Record<string, string>} */
  const errors = {};
  if (!Array.isArray(details)) {
    return errors;
  }

  for (const issue of details) {
    if (issue && typeof issue === 'object' && Array.isArray(issue.path)) {
      errors[issue.path.join('.')] ??= String(issue.message ?? 'invalid');
    }
  }

  return errors;
};

/**
 * The fetch options of one API request: a JSON body, or a file's raw bytes,
 * when there is one, cookies of this origin only.
 *
 * @param {string} method - HTTP method
 * @param {unknown} body - JSON body, or undefined for none
 * @param {RequestOptions} options - Extra headers, an abort signal and
 * whether the request outlives the page
 * @returns {RequestInit} Options for `fetch`
 */
const requestInit = (method, body, options) => {
  /** @type {Record<string, string>} */
  const headers = {
    accept: 'application/json, text/plain;q=0.9',
    ...keyHeaders(),
    ...options.headers,
  };
  // A file goes as its raw bytes (uploads to a node's inbox), anything else
  // as JSON.
  const raw = body instanceof Blob;
  if (body !== undefined) {
    headers['content-type'] = raw
      ? 'application/octet-stream'
      : 'application/json';
  }

  return {
    method,
    headers,
    body: raw || body === undefined ? body : JSON.stringify(body),
    credentials: 'same-origin',
    redirect: 'error',
    signal: options.signal,
    keepalive: options.keepalive,
  };
};

/**
 * Sends the request; an aborted request rethrows its AbortError, any other
 * failure means the daemon is unreachable.
 *
 * @param {string} url - Absolute path of the request
 * @param {RequestInit} init - Options for `fetch`
 * @returns {Promise<Response>} The answer, whatever its status
 */
const send = async (url, init) => {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }

    throw new ApiError(
      0,
      'E_NETWORK',
      'Vespiary is not reachable. Check that the daemon is running.',
      { cause: error }
    );
  }
};

/**
 * Whether an answer carries JSON.
 *
 * @param {Response} response - Any answer
 * @returns {boolean} True for an `application/json` content type
 */
const isJson = response =>
  (response.headers.get('content-type') ?? '').includes('application/json');

/**
 * Builds the ApiError of a failed answer, from its JSON error body when it has
 * one.
 *
 * @param {Response} response - An answer whose status is not ok
 * @returns {Promise<ApiError>} The error to throw
 */
const errorOf = async response => {
  const fallback = `${response.status} ${response.statusText}`;
  if (!isJson(response)) {
    return new ApiError(response.status, 'E_HTTP', fallback);
  }

  const data = await response.json();

  return new ApiError(
    response.status,
    data?.error?.code ?? 'E_HTTP',
    data?.error?.message ?? fallback,
    {
      details: data?.error?.details,
      retryAfterSec: Number(response.headers.get('retry-after')) || 0,
    }
  );
};

/**
 * A file to save, with the name the server gives it.
 *
 * @param {Response} response - A successful answer
 * @returns {Promise<{ blob: Blob, name: string | null }>} The file
 */
const readFile = async response => {
  const disposition = response.headers.get('content-disposition') ?? '';
  const blob = await response.blob();

  return { blob, name: /filename="([^"]+)"/.exec(disposition)?.[1] ?? null };
};

/** How many answers are kept to compare with the server's. */
const KEPT_ANSWERS = 30;

/**
 * The last answers of the big lists by path, with their ETags, so a refresh
 * that changes nothing costs one small 304. They are kept here because the
 * API forbids the browser to store anything a signed-in person reads, and
 * as text, since pages change what they get.
 *
 * @type {Map<string, { etag: string, text: string }>}
 */
const answers = new Map();

/**
 * Reads a successful JSON answer, keeping it when the server gave it a weak
 * ETag: a strong one is a setting's version, which no 304 answers.
 *
 * @param {string} path - Path below /api/v1
 * @param {Response} response - The answer
 * @returns {Promise<any>} The parsed JSON
 */
const readJson = async (path, response) => {
  const etag = response.headers.get('etag');
  if (!etag?.startsWith('W/')) {
    return response.json();
  }

  const text = await response.text();
  answers.delete(path);
  answers.set(path, { etag, text });
  if (answers.size > KEPT_ANSWERS) {
    answers.delete(answers.keys().next().value ?? '');
  }

  return JSON.parse(text);
};

/**
 * Forgets the kept answers once a session ended, and tells the listeners of
 * a 401.
 *
 * @param {string} path - Path below /api/v1
 * @param {number} status - The answer's status
 * @returns {void}
 */
const noteSession = (path, status) => {
  if (status === 401 || path === '/auth/logout') {
    answers.clear();
  }

  if (status === 401 && !path.startsWith('/auth/')) {
    noteUnauthenticated();
  }
};

/** The server's refusal of a sensitive action until its person confirms. */
const NEEDS_PASSKEY = 'E_CONFIRM';

/**
 * Sends one request, and sends it once more after the person confirmed with
 * their passkey, when the server asked for that. It refused before anything
 * happened, and its message says what would.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {unknown} body - JSON body, or undefined for none
 * @param {Options} [options] - Extra headers, an abort signal and `file`
 * @returns {Promise<any>} Parsed JSON, text, a file, or null for 204 and 304
 */
const request = async (method, path, body, options) => {
  try {
    const answer = await requestOnce(method, path, body, options);

    return answer;
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== NEEDS_PASSKEY) {
      throw error;
    }

    const { minutes } = /** @type {{ minutes?: number }} */ (
      error.details ?? {}
    );
    const confirmed = await askConfirmation(error.message, minutes);

    if (!confirmed) {
      throw new ApiError(
        error.status,
        NEEDS_PASSKEY,
        'Not confirmed, so nothing was changed.',
        { cause: error }
      );
    }
  }

  return requestOnce(method, path, body, options);
};

/**
 * Sends one request to the API and decodes the answer.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {unknown} body - JSON body, or undefined for none
 * @param {Options} [options] - Extra headers, an abort signal and `file`
 * @returns {Promise<any>} Parsed JSON, text, a file, or null for 204 and 304
 */
const requestOnce = async (method, path, body, options = {}) => {
  const kept = method === 'GET' ? answers.get(path) : undefined;
  const headers = kept && { 'if-none-match': kept.etag, ...options.headers };
  const response = await send(
    `${API_BASE}${path}`,
    requestInit(method, body, headers ? { ...options, headers } : options)
  );
  noteSession(path, response.status);
  keepKeys(response.headers);

  if (response.status === 304 && kept) {
    return JSON.parse(kept.text);
  }

  if (response.status === 204 || response.status === 304) {
    return null;
  }

  if (!response.ok) {
    const error = await errorOf(response);
    throw error;
  }

  if (options.file) {
    const file = await readFile(response);
    return file;
  }

  return isJson(response) ? readJson(path, response) : response.text();
};

/**
 * The dashboard's only way to talk to the daemon. Paths are relative to /api/v1
 * and must be string literals at the call site: a test checks every one of them
 * against the server's route table.
 */
export const api = {
  /**
   * Reads a resource with GET.
   *
   * @param {string} path - Path below /api/v1
   * @param {Options} [options] - Extra headers, an abort signal and `file`
   * @returns {Promise<any>} The decoded answer
   */
  get: (path, options) => request('GET', path, undefined, options),
  /**
   * Creates something or runs an action.
   *
   * @param {string} path - Path below /api/v1
   * @param {unknown} [body] - JSON body, `{}` by default
   * @param {RequestOptions} [options] - Extra headers and an abort signal
   * @returns {Promise<any>} The decoded answer
   */
  async post(path, body = {}, options) {
    const kind = connectionKind(path, body);
    if (kind) {
      const { reviewTerms } = await import('../components/terms.mjs');
      const receipt = await reviewTerms(kind);
      return request(
        'POST',
        path,
        { .../** @type {object} */ (body), ...receipt },
        options
      );
    }
    return request('POST', path, body, options);
  },
  /**
   * Replaces a resource with PUT.
   *
   * @param {string} path - Path below /api/v1
   * @param {unknown} body - JSON body, or a Blob sent as raw bytes
   * @param {RequestOptions} [options] - Extra headers and an abort signal
   * @returns {Promise<any>} The decoded answer
   */
  async put(path, body, options) {
    const value = await reviewedSettings(path, body);
    return request('PUT', path, value, options);
  },
  /**
   * Changes part of a resource.
   *
   * @param {string} path - Path below /api/v1
   * @param {unknown} body - JSON merge patch
   * @param {RequestOptions} [options] - Extra headers and an abort signal
   * @returns {Promise<any>} The decoded answer
   */
  async patch(path, body, options) {
    const patch = await reviewedSettings(path, body);
    return request('PATCH', path, patch, options);
  },
  /**
   * Deletes a resource with DELETE.
   *
   * @param {string} path - Path below /api/v1
   * @param {RequestOptions} [options] - Extra headers and an abort signal
   * @returns {Promise<any>} The decoded answer
   */
  del: (path, options) => request('DELETE', path, undefined, options),
  /**
   * Follows a GET route that streams events, over the page's one socket.
   *
   * @param {string} path - Path below /api/v1
   * @param {string} [last] - The event id it goes on after
   * @returns {LiveStream} The stream
   */
  stream: (path, last) => live.open(path, last),
};

/** @param {string} path - API path
 * @param {unknown} body - Settings or unrelated request
 * @returns {Promise<unknown>} The response body with the applicable terms receipts attached to settings updates.
 */
async function reviewedSettings(path, body) {
  const [route] = path.split('?');
  const section = route.match(/^\/settings\/([^/]+)$/)?.[1];
  const sections = route === '/settings' ? body : null;
  const entries = settingsConnections(section ? { [section]: body } : sections);
  if (!entries.length) {
    return body;
  }
  const { reviewTerms } = await import('../components/terms.mjs');
  const reviews = new Map();
  for (const kind of new Set(entries.map(item => item.kind))) {
    const receipt = await reviewTerms(kind);
    reviews.set(kind, receipt);
  }
  return { .../** @type {object} */ (body), ...settingsTerms(reviews) };
}
