import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { notFound } from '#core/errors.mjs';

import {
  IMPORT_MAP_MARKER,
  importMapJson,
  loadUi,
  loadVendor,
  toAsset,
  WEB_DIR,
} from './web-assets.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Asset } from './web-assets.mjs' */

/**
 * A page load revalidates some 40 modules; counted against the API's per-IP
 * limit, a few reloads would lock the dashboard out. The files are served
 * from memory, so they skip the limiter.
 */
const STATIC_ROUTE = { config: { rateLimit: false } };

/**
 * Adds a hash source to `script-src` of an existing policy, leaving every
 * other directive alone.
 *
 * @param {string} policy - The Content-Security-Policy header value
 * @param {string} source - The source to allow, e.g. `'sha256-…'`
 * @returns {string} The policy with the source allowed
 */
export const allowScriptHash = (policy, source) => {
  const directives = policy
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
  const index = directives.findIndex(directive =>
    /^script-src(\s|$)/.test(directive)
  );

  if (index === -1) {
    directives.push(`script-src 'self' ${source}`);
  } else {
    directives[index] = `${directives[index]} ${source}`;
  }

  return directives.join(';');
};

/**
 * Sends an asset, or 304 when the client's copy is current.
 *
 * @param {FastifyRequest} request - The request, with `If-None-Match`
 * @param {FastifyReply} reply - The reply
 * @param {{ asset: Asset, cacheControl: string }} options - What to send and
 * how long it may be cached
 * @returns {FastifyReply} The sent reply
 */
const sendAsset = (request, reply, { asset, cacheControl }) => {
  reply.header('etag', asset.etag);
  reply.header('cache-control', cacheControl);

  if (request.headers['if-none-match'] === asset.etag) {
    reply.status(304);

    return reply.send();
  }

  reply.type(asset.type);

  return reply.send(asset.body);
};

/**
 * A handler that serves files from an in-memory asset table.
 *
 * @param {Map<string, Asset>} assets - The assets by URL path
 * @param {string} cacheControl - The Cache-Control header value
 * @returns
 * {(request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>} The
 * handler
 */
const serve = (assets, cacheControl) =>
  async function serveAsset(request, reply) {
    const path = request.url.split('?')[0] ?? '';
    const asset = assets.get(path);

    if (!asset) {
      throw notFound(`no file ${path}`);
    }

    return sendAsset(request, reply, { asset, cacheControl });
  };

/**
 * The dashboard: `/` (the single page, with the import map inlined and
 * allowed by hash so the CSP needs no `unsafe-inline`), `/ui/*` (its modules
 * and styles) and `/vendor/*` (Preact, htm, signals, uPlot and SimpleWebAuthn
 * straight from node_modules). Files are read once at start.
 *
 * @param {FastifyInstance} app - The root scope
 * @returns {Promise<void>}
 */
export const registerWebRoutes = async app => {
  const vendor = await loadVendor();
  const ui = await loadUi();
  const template = await readFile(join(WEB_DIR, 'index.html'), 'utf8');
  const importMap = importMapJson();
  const digest = hash('sha256', importMap, 'base64');
  const scriptHash = `'sha256-${digest}'`;
  const page = toAsset(
    template.replace(
      IMPORT_MAP_MARKER,
      `<script type="importmap">${importMap}</script>`
    ),
    'index.html'
  );

  app.get('/', STATIC_ROUTE, async (request, reply) => {
    const policy = reply.getHeader('content-security-policy');

    if (typeof policy === 'string') {
      reply.header(
        'content-security-policy',
        allowScriptHash(policy, scriptHash)
      );
    }

    return sendAsset(request, reply, { asset: page, cacheControl: 'no-cache' });
  });

  app.get('/ui/*', STATIC_ROUTE, serve(ui, 'no-cache'));
  app.get('/vendor/*', STATIC_ROUTE, serve(vendor, 'no-cache'));
};
