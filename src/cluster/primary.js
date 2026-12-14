import { isIP } from "node:net";

import { ERROR_STATUS, invalid, unavailable, VespiaryError } from "../core/errors.js";

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * @typedef {object} PrimaryClientOptions
 * @property {string} primaryUrl                 base URL of the primary (scheme, host, optional path prefix)
 * @property {string} token                      `node` role bearer token
 * @property {typeof fetch} [fetch]
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {object} PrimaryClient
 * @property {string} baseUrl
 * @property {(method: 'GET' | 'POST', path: string, body?: unknown, options?: { timeoutMs?: number })
 *   => Promise<any>} request
 *   path is relative to `/api/v1`; errors come back as the primary's VespiaryError codes, transport failures as
 *   E_UNAVAILABLE; `timeoutMs` overrides the client's own for one request
 */

/** @param {string} host */
export function isLoopbackHost(host) {
  const plain = host.replace(/^\[|\]$/g, "");
  if (plain === "localhost" || plain.endsWith(".localhost")) return true;
  if (isIP(plain) === 4) return plain.startsWith("127.");
  return plain === "::1";
}

/**
 * Parses a primary URL. Plain http would put the node token on the wire in clear text, so it is only accepted for
 * loopback addresses unless the caller explicitly allows it (e.g. a WireGuard/Tailscale link it trusts).
 * @param {string} value
 * @param {{ allowInsecure?: boolean }} [options]
 * @returns {URL}
 */
export function parsePrimaryUrl(value, options = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`primary URL ${JSON.stringify(value)} is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw invalid("primary URL must use https");
  if (url.username || url.password) throw invalid("primary URL must not carry credentials");
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname) && !options.allowInsecure) {
    throw invalid(`primary URL ${url.origin} uses plain http; use https (or allow insecure transport explicitly)`);
  }
  url.search = "";
  url.hash = "";
  return url;
}

/**
 * @param {PrimaryClientOptions} options
 * @returns {PrimaryClient}
 */
export function createPrimaryClient(options) {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = new URL(options.primaryUrl);
  const baseUrl = `${base.origin}${base.pathname.replace(/\/+$/, "")}`;

  return {
    baseUrl,
    async request(method, path, body, requestOptions = {}) {
      /** @type {Record<string, string>} */
      const headers = { authorization: `Bearer ${options.token}`, accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      let response;
      try {
        response = await doFetch(`${baseUrl}/api/v1${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(requestOptions.timeoutMs ?? timeoutMs),
          redirect: "error",
        });
      } catch (error) {
        throw unavailable(`primary ${base.host} unreachable: ${/** @type {Error} */ (error).message}`, error);
      }
      const text = await response.text();
      /** @type {any} */
      let payload = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      if (response.ok) return payload;
      const error = payload?.error;
      const code = /** @type {import('../core/errors.js').ErrorCode} */ (
        typeof error?.code === "string" && error.code in ERROR_STATUS
          ? error.code
          : response.status >= 500
            ? "E_UNAVAILABLE"
            : "E_INVALID"
      );
      const message = typeof error?.message === "string" ? error.message : `primary answered HTTP ${response.status}`;
      throw new VespiaryError(code, message, { details: error?.details });
    },
  };
}
