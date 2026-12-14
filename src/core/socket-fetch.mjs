import { once } from 'node:events';
import { request } from 'node:http';
import { Readable } from 'node:stream';

/** @import { IncomingMessage } from 'node:http' */
/** @import { SocketFetchInit } from './types.d.ts' */

/**
 * Copies a Node response's headers into a fetch `Headers`.
 *
 * @param {IncomingMessage} res - The Node response
 * @returns {Headers} The same headers, repeated ones appended
 */
const toHeaders = res => {
  const headers = new Headers();

  for (const [name, value] of Object.entries(res.headers)) {
    for (const item of [value ?? []].flat()) {
      headers.append(name, item);
    }
  }

  return headers;
};

/**
 * Wraps a Node response as a fetch `Response` whose body streams.
 *
 * @param {IncomingMessage} res - The Node response
 * @param {string | undefined} method - The request method
 * @returns {Response} The fetch response
 */
const toResponse = (res, method) => {
  const status = res.statusCode ?? 500;
  const nullBody = status === 204 || status === 304 || method === 'HEAD';

  if (nullBody) {
    res.resume();
  }

  const body = nullBody
    ? null
    : /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(res));

  return new Response(body, {
    status,
    statusText: res.statusMessage,
    headers: toHeaders(res),
  });
};

/**
 * `fetch` over a unix socket (the global fetch cannot dial one without
 * undici's Agent). Returns a real `Response` whose body streams, so SSE works
 * too.
 *
 * @param {string} socketPath - The unix socket to connect to
 * @param {string} path - The request path, e.g. `/api/v1/status`
 * @param {SocketFetchInit} [init] - Method, headers, body and abort signal
 * @returns {Promise<Response>} The response, once its headers arrived
 */
export const socketFetch = async (socketPath, path, init = {}) => {
  /** @type {Record<string, string>} */
  const headers = { host: 'localhost', ...init.headers };

  const hasLength = Object.keys(headers).some(
    name => name.toLowerCase() === 'content-length'
  );

  if (init.body !== undefined && !hasLength) {
    headers['content-length'] = String(Buffer.byteLength(init.body));
  }

  const req = request({
    socketPath,
    path,
    method: init.method ?? 'GET',
    headers,
    signal: init.signal,
  });

  // An error after the headers (an abort while the body streams) reaches the
  // caller through the body stream; without a listener it would crash.
  req.on('error', () => {});
  req.end(init.body);

  const [res] = await once(req, 'response');

  return toResponse(res, init.method);
};
