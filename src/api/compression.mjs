import { hash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

import {
  COMPRESS_MIN_BYTES,
  COMPRESSIBLE_TYPE,
  CREDENTIAL_ROUTE,
  ETAG_LENGTH,
} from './constants.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */

/** @typedef {'br' | 'gzip'} Encoding */

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Compression effort: `once` for files kept compressed, `live` for answers. */
const QUALITY = {
  once: { br: 9, gzip: 9 },
  live: { br: 4, gzip: 5 },
};

/**
 * The best encoding a client takes: brotli, else gzip, else none. A coding
 * with `q=0` is refused, and `*` stands for those not named.
 *
 * @param {string | string[] | undefined} header - `Accept-Encoding`
 * @param {Encoding[]} [encodings] - Available encodings, in preference order
 * @returns {Encoding | null} The encoding, or null to send the body as it is
 */
export const acceptedEncoding = (header, encodings = ['br', 'gzip']) => {
  /** @type {Map<string, number>} */
  const accepted = new Map();

  for (const part of String(header ?? '').split(',')) {
    const [name = '', ...options] = part
      .toLowerCase()
      .split(';')
      .map(piece => piece.trim());
    const quality = options.find(option => option.startsWith('q='));

    accepted.set(name, quality ? Number(quality.slice(2)) : 1);
  }

  const rest = accepted.get('*') ?? 0;

  for (const encoding of encodings) {
    if ((accepted.get(encoding) ?? rest) > 0) {
      return encoding;
    }
  }

  return null;
};

/**
 * Compresses a body off the event loop.
 *
 * @param {Buffer | string} body - The body
 * @param {Encoding} encoding - The encoding
 * @param {keyof typeof QUALITY} [effort] - `once` when the result is kept
 * @returns {Promise<Buffer>} The compressed body
 */
export const compress = (body, encoding, effort = 'live') => {
  const quality = QUALITY[effort][encoding];

  return encoding === 'br'
    ? brotli(body, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: quality,
          [constants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(body),
        },
      })
    : gzipAsync(body, { level: quality });
};

/**
 * Says an answer depends on `Accept-Encoding`, next to what it varies by
 * already.
 *
 * @param {FastifyReply} reply - The reply
 * @returns {void}
 */
export const varyByEncoding = reply => {
  const vary = [reply.getHeader('vary') ?? []].flat().join(', ');

  if (!/\baccept-encoding\b/i.test(vary)) {
    reply.header('vary', vary ? `${vary}, accept-encoding` : 'accept-encoding');
  }
};

/**
 * Removes the weak marker for the ETag comparison used on reads.
 * @param {string} tag - The header or response tag
 * @returns {string} The comparable tag
 */
const weakTag = tag => tag.replace(/^W\//, '');

/**
 * Whether `If-None-Match` names an ETag, by the weak comparison GET uses.
 *
 * @param {FastifyRequest} request - The request
 * @param {string} etag - The current ETag
 * @returns {boolean} True when the client's copy is current
 */
export const matchesEtag = (request, etag) => {
  const known = request.headers['if-none-match'];

  return (
    known === '*' ||
    String(known ?? '')
      .split(',')
      .some(tag => weakTag(tag.trim()) === weakTag(etag))
  );
};

/**
 * Whether another site made the browser send this request. The length of a
 * compressed answer tells such a page about its content (BREACH), so it gets
 * the plain one. Clients that are no browsers send no such header.
 *
 * @param {FastifyRequest} request - The request
 * @returns {boolean} True for a cross-site request
 */
export const isCrossSite = request =>
  ['cross-site', 'same-site'].includes(
    String(request.headers['sec-fetch-site'] ?? '')
  );

/**
 * Whether an answer may be compressed: a whole text body of a GET that hands
 * out no credentials and has not been encoded by its route.
 *
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @param {unknown} payload - The serialized body
 * @returns {payload is string | Buffer} True when it may
 */
const mayCompress = (request, reply, payload) =>
  (typeof payload === 'string' || Buffer.isBuffer(payload)) &&
  request.method === 'GET' &&
  reply.statusCode === 200 &&
  !reply.hasHeader('content-encoding') &&
  COMPRESSIBLE_TYPE.test(String(reply.getHeader('content-type') ?? '')) &&
  !CREDENTIAL_ROUTE.test(request.routeOptions.url ?? '') &&
  Buffer.byteLength(payload) >= COMPRESS_MIN_BYTES;

/**
 * Compresses the answers clients take compressed, and gives those of routes
 * with `config.etag` an ETag, so a refresh that changes nothing is a 304.
 * Streams and hijacked replies (server-sent events, WebSocket, MCP, file
 * downloads) pass through untouched: only bodies already whole in memory
 * are looked at.
 *
 * @param {FastifyInstance} app - The Fastify instance
 * @returns {void}
 */
export const registerCompression = app => {
  app.addHook('onSend', async (request, reply, payload) => {
    const { etag: tagged } = /** @type {{ etag?: boolean }} */ (
      request.routeOptions.config ?? {}
    );

    if (tagged && reply.statusCode === 200 && typeof payload === 'string') {
      const digest = hash('sha256', payload, 'base64url');
      const etag = `W/"${digest.slice(0, ETAG_LENGTH)}"`;

      reply.header('etag', etag);

      if (matchesEtag(request, etag)) {
        reply.status(304);
        reply.removeHeader('content-type');
        reply.removeHeader('content-length');
        varyByEncoding(reply);

        return null;
      }
    }

    if (!mayCompress(request, reply, payload)) {
      return payload;
    }

    varyByEncoding(reply);

    const encoding = isCrossSite(request)
      ? null
      : acceptedEncoding(request.headers['accept-encoding']);

    if (!encoding) {
      return payload;
    }

    const packed = await compress(payload, encoding);

    reply.header('content-encoding', encoding);
    reply.removeHeader('content-length');

    return packed;
  });
};
