import {
  invalid,
  knownErrorCode,
  unavailable,
  VespiaryError,
} from '#core/errors.mjs';
import { isLoopbackAddress } from '#core/net.mjs';

import { PRIMARY_TIMEOUT_MS } from './constants.mjs';
import { TUNNEL_FALLBACK } from './tunnel-client.mjs';

/** @import { PrimaryClient, PrimaryClientOptions } from './types.d.ts' */

/**
 * Whether a URL host name is a loopback host: `localhost`, a `.localhost`
 * name, 127.0.0.0/8 or ::1.
 *
 * @param {string} host - The host name, IPv6 literals possibly bracketed
 * @returns {boolean} True for loopback
 */
export const isLoopbackHost = host =>
  host === 'localhost' ||
  host.endsWith('.localhost') ||
  isLoopbackAddress(host);

/**
 * Parses a primary URL. Plain http would put the node token on the wire in
 * clear text, so it is only accepted for loopback addresses unless the caller
 * explicitly allows it (e.g. a WireGuard/Tailscale link it trusts).
 *
 * @param {string} value - The URL as configured or typed
 * @param {{ allowInsecure?: boolean }} [options] - Whether plain http is
 * allowed to any host
 * @returns {URL} The URL without query or fragment
 */
export const parsePrimaryUrl = (value, options = {}) => {
  const url = URL.parse(value);

  if (!url) {
    throw invalid(`primary URL ${JSON.stringify(value)} is not a valid URL`);
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw invalid('primary URL must use https');
  }

  if (url.username || url.password) {
    throw invalid('primary URL must not carry credentials');
  }

  const insecure = url.protocol === 'http:' && !isLoopbackHost(url.hostname);

  if (insecure && !options.allowInsecure) {
    throw invalid(
      `primary URL ${url.origin} uses plain http; use https (or allow insecure transport explicitly)`
    );
  }

  url.search = '';
  url.hash = '';

  return url;
};

/**
 * Parses a response body as JSON.
 *
 * @param {string} text - The body
 * @returns {any} The parsed value, or null for an empty or non-JSON body
 */
const parseBody = text => {
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Turns a failed response into the primary's VespiaryError: its own code
 * when it sent a known one, else one by status class.
 *
 * @param {Response} response - The response
 * @param {any} payload - The parsed body
 * @returns {VespiaryError} The error to throw
 */
const primaryError = (response, payload) => {
  const error = payload?.error;
  const fallback = response.status >= 500 ? 'E_UNAVAILABLE' : 'E_INVALID';
  const message =
    typeof error?.message === 'string'
      ? error.message
      : `primary answered HTTP ${response.status}`;

  return new VespiaryError(knownErrorCode(error?.code) ?? fallback, message, {
    details: error?.details,
  });
};

/**
 * A JSON client for the primary's API, authenticated with the node token:
 * over the tunnel while it is up, else over HTTPS.
 *
 * @param {PrimaryClientOptions} options - The primary URL, token, fetch and
 * default timeout
 * @returns {PrimaryClient} The client
 */
export const createPrimaryClient = options => {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? PRIMARY_TIMEOUT_MS;
  const base = new URL(options.primaryUrl);
  const baseUrl = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;

  return {
    baseUrl,

    /**
     * Calls the primary and returns its JSON answer.
     *
     * @param {'GET' | 'POST'} method - The HTTP method
     * @param {string} path - The path below `/api/v1`
     * @param {unknown} [body] - The JSON body
     * @param {{ timeoutMs?: number }} [requestOptions] - A timeout for this
     * call only
     * @returns {Promise<any>} The parsed answer
     */
    async request(method, path, body, requestOptions = {}) {
      const callTimeoutMs = requestOptions.timeoutMs ?? timeoutMs;

      if (options.tunnel) {
        const tunnelled = await options.tunnel.request(method, path, body, {
          timeoutMs: callTimeoutMs,
        });

        if (tunnelled !== TUNNEL_FALLBACK) {
          return tunnelled;
        }
      }

      /** @type {Record<string, string>} */
      const headers = {
        authorization: `Bearer ${options.token}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      };
      let response;

      try {
        response = await doFetch(`${baseUrl}/api/v1${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(callTimeoutMs),
          redirect: 'error',
        });
      } catch (error) {
        throw unavailable(
          `primary ${base.host} unreachable: ${/** @type {Error} */ (error).message}`,
          error
        );
      }

      const text = await response.text();
      const payload = parseBody(text);

      if (!response.ok) {
        throw primaryError(response, payload);
      }

      return payload;
    },
  };
};
