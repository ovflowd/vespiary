import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { notFound } from '#core/errors.mjs';

import { allowSource } from '../csp.mjs';
import { validate } from '../helpers.mjs';
import { registerApiReferenceRoutes } from '../openapi/routes.mjs';
import { approvalNoticeParams } from './approvals.mjs';
import { MERMAID_ASSET, markdownAssetHeaders } from './markdown-assets.mjs';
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
const allowScriptHash = (policy, source) =>
  allowSource(policy, 'script-src', source);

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

    reply.headers(markdownAssetHeaders(path));
    return sendAsset(request, reply, { asset, cacheControl });
  };

/**
 * Loads the optional Mermaid bundle on its first diagram request.
 * @returns {Promise<Asset>} The pinned renderer module
 */
const loadMermaid = async () => {
  const body = await readFile(join(WEB_DIR, 'vendor/mermaid/mermaid.mjs'));
  return toAsset(body, 'mermaid.mjs');
};

/**
 * Serves dashboard assets, keeping Mermaid off the dashboard startup path.
 * @param {Map<string, Asset>} assets - The dashboard's loaded assets
 * @returns {(request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>} UI handler
 */
const serveUi = assets => {
  const ordinary = serve(assets, 'no-cache');
  /** @type {Promise<Asset> | undefined} */
  let mermaid;
  return async (request, reply) => {
    if (request.url.split('?')[0] !== MERMAID_ASSET) {
      return ordinary(request, reply);
    }
    mermaid ??= loadMermaid();
    const asset = await mermaid;
    reply.headers(markdownAssetHeaders(MERMAID_ASSET));
    return sendAsset(request, reply, { asset, cacheControl: 'no-cache' });
  };
};

/**
 * The dashboard: `/` (the single page, with the import map inlined and
 * allowed by hash so the CSP needs no `unsafe-inline`), `/ui/*` (its modules
 * and styles) and `/vendor/*` (Preact, htm, signals, uPlot and SimpleWebAuthn
 * straight from node_modules). Files are read once at start. The API
 * reference at `/api/docs` comes with it.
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

  app.get('/approvals/:ref', async (request, reply) => {
    const { ref } = validate(approvalNoticeParams, request.params, 'params');
    return reply.redirect(`/#/approvals?ref=${ref}`);
  });
  app.get('/integrations/git', async (request, reply) => {
    const incoming = new URL(request.url, 'https://dashboard.invalid');
    const result = new URLSearchParams();
    for (const key of ['state', 'code']) {
      const value = incoming.searchParams.get(key);
      if (value) {
        result.set(key, value);
      }
    }
    return reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .redirect(`/#/integrations/git?${result}`);
  });

  app.get('/ui/*', STATIC_ROUTE, serveUi(ui));
  app.get('/vendor/*', STATIC_ROUTE, serve(vendor, 'no-cache'));
  await registerApiReferenceRoutes(app);
};
