const BASE = "/api/v1";

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** @type {Set<() => void>} */
const unauthenticatedListeners = new Set();

/**
 * Called whenever the API answers 401 (session expired or revoked elsewhere).
 * @param {() => void} fn
 */
export function onUnauthenticated(fn) {
  unauthenticatedListeners.add(fn);
  return () => unauthenticatedListeners.delete(fn);
}

/**
 * Turns zod issues from an E_INVALID response into `{ "path.to.field": "message" }` for inline form errors.
 * @param {unknown} details
 * @returns {Record<string, string>}
 */
export function fieldErrors(details) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!Array.isArray(details)) return out;
  for (const issue of details) {
    if (issue && typeof issue === "object" && Array.isArray(issue.path)) {
      const key = issue.path.join(".");
      out[key] ??= String(issue.message ?? "invalid");
    }
  }
  return out;
}

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} body
 * @param {{ signal?: AbortSignal, headers?: Record<string, string> }} [options]
 */
async function request(method, path, body, options = {}) {
  /** @type {Record<string, string>} */
  const headers = { accept: "application/json, text/plain;q=0.9", ...options.headers };
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: payload,
      credentials: "same-origin",
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "E_NETWORK", "Vespiary is not reachable. Check that the daemon is running.");
  }
  if (response.status === 401 && !path.startsWith("/auth/")) {
    for (const listener of unauthenticatedListeners) listener();
  }
  if (response.status === 204 || response.status === 304) return null;
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    let code = "E_HTTP";
    let message = `${response.status} ${response.statusText}`;
    let details;
    if (type.includes("application/json")) {
      const data = await response.json();
      code = data?.error?.code ?? code;
      message = data?.error?.message ?? message;
      details = data?.error?.details;
    }
    throw new ApiError(response.status, code, message, details);
  }
  if (type.includes("application/json")) return response.json();
  return response.text();
}

/**
 * The dashboard's only way to talk to the daemon. Paths are relative to /api/v1 and must be string literals at the
 * call site: a test checks every one of them against the server's route table.
 */
export const api = {
  /**
   * @param {string} path
   * @param {{ signal?: AbortSignal, headers?: Record<string, string> }} [options]
   */
  get: (path, options) => request("GET", path, undefined, options),
  /**
   * @param {string} path
   * @param {unknown} [body]
   * @param {{ signal?: AbortSignal, headers?: Record<string, string> }} [options]
   */
  post: (path, body = {}, options) => request("POST", path, body, options),
  /**
   * @param {string} path
   * @param {unknown} body
   * @param {{ signal?: AbortSignal, headers?: Record<string, string> }} [options]
   */
  put: (path, body, options) => request("PUT", path, body, options),
  /**
   * @param {string} path
   * @param {unknown} body
   * @param {{ signal?: AbortSignal, headers?: Record<string, string> }} [options]
   */
  patch: (path, body, options) => request("PATCH", path, body, options),
  /**
   * @param {string} path
   * @param {{ signal?: AbortSignal }} [options]
   */
  del: (path, options) => request("DELETE", path, undefined, options),
  /**
   * Server-sent events from a GET route.
   * @param {string} path
   */
  stream: (path) => new EventSource(`${BASE}${path}`),
};
