import { hash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { requireRead } from '../auth/guard.mjs';
import { acceptedEncoding, isCrossSite, matchesEtag } from '../compression.mjs';
import { ETAG_LENGTH, STATIC_ROUTE } from '../constants.mjs';
import { allowSource } from '../csp.mjs';
import { WEB_DIR } from '../routes/web-assets.mjs';
import {
  DOCUMENT_PATH,
  REDOC_FILE,
  REDOC_PATH,
  REFERENCE_PATH,
} from './constants.mjs';
import { buildOpenApiDocument } from './document.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */

/**
 * @typedef {object} RedocBundle
 * @property {Buffer} body - The bundle
 * @property {Buffer} gzipped - The same, gzipped
 * @property {string} digest - Its SHA-256, shortened, for the ETag
 */

const gzipAsync = promisify(gzip);

/** Where the page's script is served. */
const SCRIPT_PATH = `${REFERENCE_PATH}/reference.mjs`;

/**
 * Starts Redoc on the page. Served as a file, since the CSP allows no inline
 * script; the nonce lets Redoc's styled-components insert their styles.
 */
const SCRIPT = `import { init } from '${REDOC_PATH}';

const nonce = document.querySelector('meta[property="csp-nonce"]')?.getAttribute('content') ?? undefined;

init('${DOCUMENT_PATH}', { disableTelemetry: true, router: 'hash', nonce }, document.getElementById('reference'));
`;

/**
 * The reference page, with the nonce its styles are allowed by.
 *
 * @param {string} nonce - This response's style nonce
 * @returns {string} The HTML
 */
const referencePage = nonce => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="no-referrer">
    <meta property="csp-nonce" content="${nonce}">
    <title>Vespiary API reference</title>
    <link rel="icon" href="/ui/favicon.svg">
  </head>
  <body>
    <div id="reference"></div>
    <noscript><p>The API reference needs JavaScript. The <a href="${DOCUMENT_PATH}">OpenAPI document</a> has the same content.</p></noscript>
    <script type="module" src="${SCRIPT_PATH}"></script>
  </body>
</html>
`;

/**
 * The dashboard's policy, loosened for Redoc's styles only, by nonce.
 * Scripts stay `'self'`: without `'unsafe-eval'` Redoc cannot build its
 * search worker and searches on the page instead.
 *
 * @param {string} policy - The Content-Security-Policy the page would get
 * @param {string} nonce - This response's style nonce
 * @returns {string} The page's policy
 */
export const referencePolicy = (policy, nonce) =>
  allowSource(policy, 'style-src', `'nonce-${nonce}'`);

/**
 * The OpenAPI document as a daemon serves it, with the daemon itself as the
 * server, wherever it listens.
 *
 * @returns {string} The JSON
 */
const servedDocument = () =>
  JSON.stringify({
    ...buildOpenApiDocument(),
    servers: [
      { url: '/', description: 'The daemon that serves this document' },
    ],
  });

/**
 * Reads and gzips the vendored Redoc.
 *
 * @returns {Promise<RedocBundle>} The bundle
 */
const loadRedoc = async () => {
  const body = await readFile(join(WEB_DIR, REDOC_FILE));
  const gzipped = await gzipAsync(body);
  const digest = hash('sha256', body, 'base64url').slice(0, ETAG_LENGTH);

  return { body, gzipped, digest };
};

/**
 * Gets Redoc on the first request for it, not at every start: few open the
 * reference, and its 2.5 MB need not sit in every daemon's memory or go over
 * the wire uncompressed. A failed read is tried again on the next request.
 *
 * @returns {() => Promise<RedocBundle>} Gets the bundle
 */
const lazyRedoc = () => {
  /** @type {Promise<RedocBundle> | null} */
  let loading = null;

  return async () => {
    loading ??= loadRedoc();

    try {
      const bundle = await loading;

      return bundle;
    } catch (error) {
      loading = null;
      throw error;
    }
  };
};

/**
 * Serves Redoc: gzipped to a client that takes it, or 304 when the client's
 * copy is current.
 *
 * @param {() => Promise<RedocBundle>} getRedoc - Gets the bundle
 * @returns {(request: FastifyRequest, reply: FastifyReply) =>
 * Promise<FastifyReply>} The handler
 */
const serveRedoc = getRedoc => async (request, reply) => {
  const redoc = await getRedoc();
  // Prefer the cached gzip body. The shared hook can still encode with Brotli.
  const encoding = acceptedEncoding(
    request.headers['accept-encoding'],
    isCrossSite(request) ? ['gzip'] : ['gzip', 'br']
  );
  const etag = `"${redoc.digest}${encoding ? `-${encoding}` : ''}"`;

  reply.header('etag', etag);
  reply.header('cache-control', 'no-cache');
  reply.header('vary', 'accept-encoding');

  if (matchesEtag(request, etag)) {
    return reply.status(304).send();
  }

  reply.type('text/javascript; charset=utf-8');

  if (encoding === 'gzip') {
    reply.header('content-encoding', 'gzip');

    return reply.send(redoc.gzipped);
  }

  return reply.send(redoc.body);
};

/**
 * Serves the page: a browser without a session goes to the dashboard to sign
 * in first.
 *
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The sent reply
 */
const servePage = async (request, reply) => {
  if (!request.auth) {
    return reply.redirect('/', 303);
  }

  await requireRead()(request);

  const nonce = randomBytes(16).toString('base64');
  const policy = reply.getHeader('content-security-policy');

  if (typeof policy === 'string') {
    reply.header('content-security-policy', referencePolicy(policy, nonce));
  }

  reply.header('cache-control', 'no-store');
  reply.type('text/html; charset=utf-8');

  return reply.send(referencePage(nonce));
};

/**
 * A browser loads the reference's files by itself, and they hold nothing of
 * this installation, so the session cookie is enough. A new object each time:
 * Fastify writes into it.
 *
 * @returns {{ preHandler: ReturnType<typeof requireRead>, config: { sessionProof: 'cookie' } }}
 * The route options
 */
const readByCookie = () => ({
  preHandler: requireRead(),
  config: { sessionProof: 'cookie' },
});

/**
 * The API reference at `/api/docs`, for anyone with a read role: the page,
 * its script, Redoc and the OpenAPI document it renders. Only the page loads
 * Redoc, so its 2.5 MB are not for anyone who asks; like the dashboard's
 * files, it skips the rate limit. The document and Redoc are read on the
 * first request and kept.
 *
 * @param {FastifyInstance} app - The root scope
 * @returns {Promise<void>}
 */
export const registerApiReferenceRoutes = async app => {
  /** @type {string | null} */
  let document = null;

  app.get(REFERENCE_PATH, { config: { sessionProof: 'cookie' } }, servePage);
  app.get(
    REDOC_PATH,
    {
      ...readByCookie(),
      config: { ...STATIC_ROUTE.config, sessionProof: 'cookie' },
    },
    serveRedoc(lazyRedoc())
  );

  app.get(SCRIPT_PATH, readByCookie(), async (_, reply) => {
    reply.header('cache-control', 'no-cache');
    reply.type('text/javascript; charset=utf-8');

    return SCRIPT;
  });

  app.get(DOCUMENT_PATH, readByCookie(), async (_, reply) => {
    document ??= servedDocument();
    reply.header('cache-control', 'no-cache');
    reply.type('application/json; charset=utf-8');

    return document;
  });
};
