import {
  hasErrorCode,
  isVespiaryError,
  unavailable,
  VespiaryError,
} from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { HOST_TIMEOUT_MS } from './constants.mjs';
import { refusal } from './github-rate-limit.mjs';

/** @import { FetchLike } from './types.d.ts' */

/**
 * @typedef {object} HostRequest
 * @property {boolean} [verifyEndpoint] - Refuse redirected verification
 * @property {Record<string, string>} [headers] - Provider API headers
 * @property {string} [method] - GET by default
 * @property {string | null} [token] - Sent as a bearer token
 * @property {string} [auth] - A whole Authorization header instead
 * @property {string} [etag] - Conditional GET validator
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
 * @param {(message:string)=>string} diagnostic - Scrub a host message
 * @returns {any} Parsed response or null
 */
const responseBody = (text, credential, status, diagnostic) => {
  const parsed = parseJsonOrNull(text);
  if (
    credential &&
    status >= 300 &&
    JSON.stringify(parsed).includes(JSON.stringify(credential).slice(1, -1))
  ) {
    return { message: '[redacted]' };
  }

  for (const field of ['message', 'error_description', 'error']) {
    if (parsed?.[field] !== undefined) {
      parsed[field] =
        typeof parsed[field] === 'string'
          ? diagnostic(parsed[field])
          : undefined;
    }
  }

  return parsed;
};

/**
 * Device codes can be short and echoed as standalone words in OAuth
 * errors. Keep that protocol-specific rule out of generic diagnostics.
 * @param {string} message - Host error
 * @param {string} [code] - Code sent to the token endpoint
 * @returns {string} Diagnostic without standalone short codes
 */
const maskDeviceCode = (message, code) =>
  code && code.length < 8
    ? message.replaceAll(/[^\s"',;]+/g, word =>
        word === code ? '[redacted]' : word
      )
    : message;

/**
 * @param {HostRequest} request - Host request
 * @param {string | undefined} credential - Authorization credential
 * @returns {(message:string)=>string} Scrubber for this request
 */
const diagnosticsFor = (request, credential) => {
  const form = request.form ?? {};
  const secrets = [
    credential,
    form.device_code,
    form.code,
    form.code_verifier,
    form.client_secret,
    form.refresh_token,
  ];
  /**
   * @param {string} message - Host error
   * @returns {string} Sanitized diagnostic
   */
  const diagnostic = message =>
    scrubText(maskDeviceCode(message, form.device_code), 200, ...secrets);
  return diagnostic;
};

/** A blocked address or a redirect. Unlike an error of the host, these quote
 * nothing that could hold a credential.
 * @param {unknown} error - Failed request
 * @returns {VespiaryError|undefined} The refusal of `guardedFetch` */
const ownRefusal = error => (isVespiaryError(error) ? error : undefined);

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
    ...request.headers,
  };
  if (request.etag) {
    headers['if-none-match'] = request.etag;
  }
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

  const credential = headers.authorization?.replace(/^\S+\s+/, '');
  const diagnostic = diagnosticsFor(request, credential);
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
      throw unavailable(
        `${new URL(url).host} did not answer`,
        ownRefusal(error)
      );
    }
    throw unavailable(
      `${new URL(url).host} did not answer: ${diagnostic(error instanceof Error ? error.message : String(error))}`,
      ownRefusal(error)
    );
  }

  const parsed = responseBody(text, credential, response.status, diagnostic);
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

  return `HTTP ${response.status}${message ? `: ${scrubText(message, 200)}` : ''}`;
};

/** Keep the host status and retry hints separate from the public API error. */
export class HostHttpError extends VespiaryError {
  /**
   * @param {HostResponse} response - Failed host call
   * @param {string} what - Requested operation
   */
  constructor(response, what) {
    super(
      response.status >= 500 ? 'E_UNAVAILABLE' : 'E_INVALID',
      `${what} failed: ${hostError(response)}`
    );
    const headers = new Headers();
    for (const name of [
      'retry-after',
      'x-ratelimit-remaining',
      'x-ratelimit-reset',
    ]) {
      const value = response.headers.get(name);
      if (value !== null) {
        headers.set(name, value);
      }
    }
    this.response = {
      status: response.status,
      headers,
      ...refusal(response.status === 403 ? response.body : null),
    };
  }
}

/**
 * Tells a host that is away or wants a pause from a refusal that lasts until
 * somebody changes the account, its permissions or the settings.
 *
 * @param {unknown} error - Why the host gave no usable answer
 * @returns {boolean} Whether the same request can work later
 */
export const canAskAgain = error => {
  if (!isVespiaryError(error)) {
    return true;
  }
  if (error instanceof HostHttpError) {
    const { status, headers, rateLimitMessage } = error.response;
    const paused =
      rateLimitMessage ||
      headers.has('retry-after') ||
      headers.get('x-ratelimit-remaining') === '0';
    if ([408, 429].includes(status) || (status === 403 && paused)) {
      return true;
    }
  }
  return (
    error.code === 'E_UNAVAILABLE' && !hasErrorCode(error.cause, 'E_INVALID')
  );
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

  throw new HostHttpError(response, what);
};
