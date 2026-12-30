import { ERROR_STATUS } from '#core/constants.mjs';
import { knownErrorCode, unavailable, VespiaryError } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { parseSse } from './sse.mjs';

/** @import { ErrorCode } from '#core/errors.mjs' */
/**
 * @import {
 *   Client,
 *   Query,
 *   RequestOptions,
 *   SseEvent,
 *   Target,
 * } from './types.d.ts'
 */

/**
 * The error code the API uses for an HTTP status.
 *
 * @param {number} status - The HTTP status
 * @returns {ErrorCode} The matching code, `E_INTERNAL` when none matches
 */
const codeForStatus = status => {
  const entry = Object.entries(ERROR_STATUS).find(
    ([, value]) => value === status
  );

  return /** @type {ErrorCode} */ (entry ? entry[0] : 'E_INTERNAL');
};

/**
 * Turns a failed API answer into the error the daemon described. A 404 that is
 * not about a missing resource means the daemon lacks the route.
 *
 * @param {Response} response - The failed answer
 * @param {string} what - The request, as `METHOD path`
 * @returns {Promise<VespiaryError>} The error to throw
 */
export const responseError = async (response, what) => {
  const text = await response.text();
  const error = parseJsonOrNull(text)?.error;
  const code = knownErrorCode(error?.code) ?? codeForStatus(response.status);
  const noRoute = !error || String(error.message).startsWith('no route for ');
  const message =
    response.status === 404 && noRoute
      ? `${what}: not supported by this daemon (404)`
      : (error?.message ??
        (text.trim() || `${response.status} ${response.statusText}`));

  return new VespiaryError(
    code,
    // Only a dashboard session given with --session gets this answer, and no
    // terminal can ask for its passkey. Confirming changes the session's id.
    code === 'E_CONFIRM'
      ? `${message}: this needs your passkey. Open the dashboard at /#/confirm in the browser this session is from, confirm there, then run this again with the new id of its session`
      : message,
    { details: error?.details }
  );
};

/**
 * The query string for a request: `false`, null and undefined values are
 * left out, arrays repeat their key.
 *
 * @param {Query} [query] - The query values
 * @returns {string} `?a=1&b=2`, or empty
 */
const queryString = query => {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === false) {
      continue;
    }

    for (const item of [value].flat()) {
      params.append(key, String(item));
    }
  }

  const text = params.toString();

  return text ? `?${text}` : '';
};

/**
 * How the target reads in messages.
 *
 * @param {Target} target - The daemon
 * @returns {string} The socket path or the URL
 */
const describeTarget = target =>
  target.kind === 'socket' ? `unix socket ${target.socket}` : target.url;

/**
 * Explains why the daemon could not be reached, with what to do about it.
 *
 * @param {unknown} error - The connection error
 * @param {Target} target - The daemon
 * @returns {VespiaryError} An `E_UNAVAILABLE` error
 */
const connectionError = (error, target) => {
  const code =
    /** @type {NodeJS.ErrnoException} */ (error).code ??
    /** @type {any} */ (error)?.cause?.code;

  if (code === 'EACCES') {
    return unavailable(
      `permission denied on ${describeTarget(target)}: run as the user that owns the daemon`,
      error
    );
  }

  const start = isRoot()
    ? '`systemctl start vespiary`'
    : '`vespiary daemon` (or `systemctl --user start vespiary`)';
  const hint =
    target.kind === 'socket'
      ? `start it with ${start}, or pass --url for a remote node`
      : 'check --url and that the daemon is running';

  return unavailable(
    `cannot reach the Vespiary daemon at ${describeTarget(target)}: ${hint}`,
    error
  );
};

/**
 * Whether an error is the abort of a request or stream.
 *
 * @param {unknown} error - The error
 * @returns {boolean} True for an `AbortError`
 */
const isAbort = error => /** @type {Error} */ (error)?.name === 'AbortError';

/**
 * What a request that got no answer throws: the caller's own abort as it is.
 *
 * @param {unknown} error - The error
 * @param {Target} target - The daemon
 * @param {RequestOptions} options - The request options
 * @returns {unknown} The error to throw
 */
const sendError = (error, target, options) => {
  if (!isAbort(error)) {
    return connectionError(error, target);
  }

  return options.signal
    ? error
    : unavailable(
        `the Vespiary daemon at ${describeTarget(target)} did not answer in time`,
        error
      );
};

/**
 * Sends one request to the target, over the socket or HTTP(S).
 *
 * @param {Target} target - The daemon
 * @param {{ method: string, path: string, options: RequestOptions }} request
 * - The method, the absolute server path and the request options
 * @returns {Promise<Response>} The answer
 */
const sendTo = async (target, { method, path, options }) => {
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json', ...options.headers };
  /** @type {string | Uint8Array<ArrayBuffer> | undefined} */
  let body;

  if (options.raw !== undefined) {
    body = options.raw;
    headers['content-type'] = 'application/octet-stream';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }

  const full = `${path}${queryString(options.query)}`;
  const init = { method, headers, body, signal: options.signal };

  if (target.kind === 'socket') {
    const { socket, timeoutMs } = target;
    const limit = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;

    return socketFetch(socket, full, { ...init, signal: init.signal ?? limit });
  }

  if (target.token) {
    headers.authorization = `Bearer ${target.token}`;
  }

  return fetch(`${target.url}${full}`, { ...init, redirect: 'error' });
};

/**
 * Decodes a successful API answer.
 *
 * @param {Response} response - The answer
 * @returns {Promise<any>} The JSON value, the text, or null for 204
 */
const decode = async response => {
  if (response.status === 204) {
    return null;
  }

  const type = response.headers.get('content-type') ?? '';

  if (type.includes('json')) {
    const json = await response.json();

    return json;
  }

  const text = await response.text();

  return text;
};

/**
 * Creates a thin JSON client for `/api/v1` over the unix socket or HTTP(S).
 *
 * @param {Target} target - The daemon
 * @returns {Client} The client
 */
export const createClient = target => {
  /**
   * Sends a request to an absolute server path.
   *
   * @param {string} method - The HTTP method
   * @param {string} path - The path on the server, e.g. `/healthz`
   * @param {RequestOptions} [options] - Query, body, headers and signal
   * @returns {Promise<Response>} The answer, whatever its status
   */
  const send = async (method, path, options = {}) => {
    try {
      const response = await sendTo(target, { method, path, options });

      return response;
    } catch (error) {
      throw sendError(error, target, options);
    }
  };

  /**
   * Sends a request under `/api/v1` and decodes the answer.
   *
   * @param {string} method - The HTTP method
   * @param {string} path - The path relative to `/api/v1`
   * @param {RequestOptions} [options] - Query, body, headers and signal
   * @returns {Promise<any>} The decoded answer
   * @throws {VespiaryError} The error the daemon answered with
   */
  const request = async (method, path, options) => {
    const response = await send(method, `/api/v1${path}`, options);

    if (!response.ok) {
      const error = await responseError(response, `${method} ${path}`);

      throw error;
    }

    return decode(response);
  };

  return {
    target,
    /**
     * How the daemon reads in messages.
     *
     * @returns {string} The socket path or the URL
     */
    describe: () => describeTarget(target),
    send,
    request,
    /**
     * `GET` under `/api/v1`.
     *
     * @param {string} path - The path relative to `/api/v1`
     * @param {Query} [query] - The query values
     * @returns {Promise<any>} The decoded answer
     */
    get: (path, query) => request('GET', path, { query }),
    /**
     * `POST` under `/api/v1`, with an empty object when there is no body.
     *
     * @param {string} path - The path relative to `/api/v1`
     * @param {unknown} [body] - The JSON body
     * @param {Omit<RequestOptions, 'body'>} [options] - Query, headers and
     * signal
     * @returns {Promise<any>} The decoded answer
     */
    post: (path, body, options) =>
      request('POST', path, { ...options, body: body ?? {} }),
    /**
     * `PATCH` under `/api/v1`.
     *
     * @param {string} path - The path relative to `/api/v1`
     * @param {unknown} body - The JSON merge patch
     * @param {Omit<RequestOptions, 'body'>} [options] - Query, headers and
     * signal
     * @returns {Promise<any>} The decoded answer
     */
    patch: (path, body, options) =>
      request('PATCH', path, { ...options, body }),
    /**
     * `PUT` under `/api/v1`.
     *
     * @param {string} path - The path relative to `/api/v1`
     * @param {unknown} body - The JSON body
     * @param {Omit<RequestOptions, 'body'>} [options] - Query, headers and
     * signal
     * @returns {Promise<any>} The decoded answer
     */
    put: (path, body, options) => request('PUT', path, { ...options, body }),
    /**
     * `DELETE` under `/api/v1`.
     *
     * @param {string} path - The path relative to `/api/v1`
     * @returns {Promise<any>} The decoded answer
     */
    delete: path => request('DELETE', path),
    /**
     * `GET /healthz`.
     *
     * @returns {Promise<boolean>} True when the daemon answers
     */
    async healthy() {
      const response = await send('GET', '/healthz');

      await response.body?.cancel();

      return response.ok;
    },
    /**
     * Opens an SSE stream under `/api/v1` and yields its events until the
     * server ends it or `signal` aborts.
     *
     * @param {string} path - The path relative to `/api/v1`
     * @param {{ query?: Query, signal?: AbortSignal }} [options] - Query and
     * signal
     * @yields {SseEvent} Each event
     * @returns {AsyncGenerator<SseEvent>} The events
     */
    async *stream(path, options = {}) {
      const response = await send('GET', `/api/v1${path}`, {
        query: options.query,
        headers: { accept: 'text/event-stream' },
        signal: options.signal,
      });

      if (!response.ok) {
        const error = await responseError(response, `GET ${path}`);

        throw error;
      }

      if (!response.body) {
        return;
      }

      try {
        yield* parseSse(response.body);
      } catch (error) {
        if (!isAbort(error) && !options.signal?.aborted) {
          throw error;
        }
      }
    },
  };
};
