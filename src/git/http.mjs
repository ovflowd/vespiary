import { VespiaryError } from '#core/errors.mjs';

import { HOST_TIMEOUT_MS } from './constants.mjs';

/** @import { FetchLike } from './types.d.ts' */

/**
 * @typedef {object} HostRequest
 * @property {boolean} [verifyEndpoint] - Refuse redirected verification
 * @property {string} [method] - GET by default
 * @property {string | null} [token] - Sent as a bearer token
 * @property {string} [auth] - A whole Authorization header instead
 * @property {unknown} [body] - Sent as JSON
 * @property {Record<string, string>} [form] - Sent form-encoded instead
 */

/**
 * @typedef {object} HostResponse
 * @property {number} status - The HTTP status
 * @property {any} body - The parsed JSON body, or null
 * @property {Headers} headers - The response headers
 */

/**
 * Discard errors that echo a credential before a check can store them.
 *
 * @param {string} text - Host response
 * @param {string | undefined} credential - The authorization credential
 * @param {number} status - HTTP status
 * @returns {any} Parsed response or null
 */
const responseBody = (text, credential, status) => {
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (
    credential &&
    status >= 300 &&
    JSON.stringify(parsed).includes(JSON.stringify(credential).slice(1, -1))
  ) {
    parsed = null;
  }

  return parsed;
};

/**
 * Calls a host's API and parses its JSON answer. A network failure or a
 * timeout is E_UNAVAILABLE; HTTP errors are returned for the caller to read,
 * since a 404 often means "no access".
 *
 * @param {FetchLike} fetchFn - The fetch to use
 * @param {string} url - The full URL
 * @param {HostRequest} [request] - Method, credentials and body
 * @returns {Promise<HostResponse>} The status, body and headers
 */
export const hostRequest = async (fetchFn, url, request = {}) => {
  /** @type {Record<string, string>} */
  const headers = {
    accept: 'application/json',
    'user-agent': 'vespiary',
  };
  if (request.auth) {
    headers.authorization = request.auth;
  } else if (request.token) {
    headers.authorization = `Bearer ${request.token}`;
  }

  /** @type {string | undefined} */
  let body;
  if (request.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(request.form).toString();
  } else if (request.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(request.body);
  }

  const credential = headers.authorization?.split(' ')[1];
  let response;
  let text;
  try {
    response = await fetchFn(url, {
      redirect: 'error',
      method: request.method ?? 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
    });
    if (
      request.verifyEndpoint &&
      (response.redirected || !['', new URL(url).href].includes(response.url))
    ) {
      throw new Error('unexpected verification endpoint');
    }
    text = await response.text();
  } catch (error) {
    if (credential) {
      throw new VespiaryError(
        'E_UNAVAILABLE',
        `${new URL(url).host} did not answer`
      );
    }
    throw new VespiaryError(
      'E_UNAVAILABLE',
      `${new URL(url).host} did not answer: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  const parsed = responseBody(text, credential, response.status);

  return { status: response.status, body: parsed, headers: response.headers };
};

/**
 * The host's own message for a failed call, short.
 *
 * @param {HostResponse} response - The failed response
 * @returns {string} `HTTP 401: Bad credentials`
 */
export const hostError = response => {
  const body = response.body ?? {};
  const message = [body.message, body.error_description, body.error].find(
    value => typeof value === 'string'
  );

  return `HTTP ${response.status}${message ? `: ${String(message).slice(0, 200)}` : ''}`;
};

/**
 * Throws E_UNAVAILABLE (5xx) or E_INVALID unless the response is a success.
 *
 * @param {HostResponse} response - The response
 * @param {string} what - What was asked, for the message
 * @returns {HostResponse} The same response
 */
export const expectOk = (response, what) => {
  if (response.status >= 200 && response.status < 300) {
    return response;
  }

  throw new VespiaryError(
    response.status >= 500 ? 'E_UNAVAILABLE' : 'E_INVALID',
    `${what} failed: ${hostError(response)}`
  );
};
