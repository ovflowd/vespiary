import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { notFound } from '#core/errors.mjs';

import { IMMUTABLE, STATIC_ROUTE } from '../constants.mjs';
import { allowSource } from '../csp.mjs';
import { registerApiReferenceRoutes } from '../openapi/routes.mjs';
import { idParams, validate } from '../validation.mjs';
import { approvalNoticeParams } from './approvals.mjs';
import { MERMAID_ASSET, markdownAssetHeaders } from './markdown-assets.mjs';
import {
  assetPrefix,
  IMPORT_MAP_MARKER,
  importMapJson,
  loadUi,
  loadVendor,
  preloadLinks,
  sendAsset,
  toAsset,
  WEB_DIR,
} from './web-assets.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Asset } from './web-assets.mjs' */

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
 * Look up a resolved asset path and send it with the caller's cache policy.
 * @param {FastifyRequest} request - HTTP request
 * @param {FastifyReply} reply - HTTP response
 * @param {Map<string, Asset>} assets - The assets by URL path
 * @param {{path: string, cacheControl: string}} options - Resolved URL path and cache policy
 * @returns {Promise<FastifyReply>}
 * The reply handled by the static asset sender.
 */
const servePath = async (request, reply, assets, { path, cacheControl }) => {
  const asset = assets.get(path);

  if (!asset) {
    throw notFound(`no file ${path}`);
  }

  reply.headers(markdownAssetHeaders(path));

  return sendAsset(request, reply, { asset, cacheControl });
};

/**
 * Serve a static asset under its unversioned URL.
 * @param {Map<string, Asset>} assets - The assets by URL path
 * @param {string} cacheControl - How long the response may be cached
 * @returns {(request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>} The asset handler
 */
const serve = (assets, cacheControl) => (request, reply) => {
  const path = request.url.split('?')[0] ?? '';

  return servePath(request, reply, assets, { path, cacheControl });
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
    const loading = mermaid;
    let asset;
    try {
      asset = await loading;
    } catch (error) {
      if (mermaid === loading) {
        mermaid = undefined;
      }
      throw error;
    }
    reply.headers(markdownAssetHeaders(MERMAID_ASSET));
    return sendAsset(request, reply, { asset, cacheControl: 'no-cache' });
  };
};

/**
 * Serves every file below the prefix that names the installed build, to be
 * kept for good. A page opened before an update asks below the old prefix:
 * it gets the current file, which its browser must not keep under that name.
 *
 * @param {Map<string, Asset>} assets - Every asset by its plain URL path
 * @param {string} prefix - The current prefix
 * @returns {(request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>} The handler
 */
const serveVersioned = (assets, prefix) => (request, reply) => {
  const { digest, '*': rest } = /** @type {{ digest: string, '*': string }} */ (
    request.params
  );
  const path = `/${rest}`;
  const cacheControl = prefix === `/assets/${digest}` ? IMMUTABLE : 'no-cache';

  return servePath(request, reply, assets, { path, cacheControl });
};

/**
 * The page: the template with every file below the versioned prefix, the
 * import map, and the preload links after it, since a module fetched before
 * an import map keeps some browsers from applying the map.
 *
 * @param {Map<string, Asset>} assets - Every asset by its plain URL path
 * @param {{ prefix: string, importMap: string }} build - The prefix and map
 * @returns {Promise<Asset>} The page
 */
const loadPage = async (assets, { prefix, importMap }) => {
  const template = await readFile(join(WEB_DIR, 'index.html'), 'utf8');
  const head = `<script type="importmap">${importMap}</script>
    ${preloadLinks(assets, prefix)}`;
  const page = template
    .replaceAll(/(\b(?:href|src)=")(?=\/(?:ui|vendor)\/)/g, `$1${prefix}`)
    .replace(IMPORT_MAP_MARKER, () => head);

  return toAsset(page, 'index.html');
};

/** Plain paths that other places link to, sent on to the page's own.
 * @param {FastifyInstance} app - The root scope */
function redirectPages(app) {
  app.get('/jobs/:id', async (request, reply) => {
    const { id } = validate(idParams, request.params, 'params');
    return reply.redirect(`/#/jobs/${encodeURIComponent(id)}`);
  });
  app.get('/approvals/:ref', async (request, reply) => {
    const { ref } = validate(approvalNoticeParams, request.params, 'params');
    return reply.redirect(`/#/approvals?ref=${ref}`);
  });
  // Chat masks the hash of an address, so its links go to plain paths.
  app.get('/alerts', async (_request, reply) => reply.redirect('/#/alerts'));
  app.get('/requests', async (_request, reply) =>
    reply.redirect('/#/requests')
  );
  app.get('/requests/:id', async (request, reply) => {
    const { id } = validate(idParams, request.params, 'params');
    return reply.redirect(`/#/requests/${encodeURIComponent(id)}`);
  });
}

/**
 * The dashboard: `/` (the single page, with the import map inlined and
 * allowed by hash so the CSP needs no `unsafe-inline`), and its files: the
 * modules and styles of `/ui/*`, and `/vendor/*` (Preact, htm, signals, uPlot
 * and SimpleWebAuthn straight from node_modules). The page loads both below
 * `/assets/<digest>`, where browsers keep them; the plain paths, for links
 * from other pages and the diagram frame, are checked on every use. Files
 * are read once at start. The API reference at `/api/docs` comes with it.
 *
 * @param {FastifyInstance} app - The root scope
 * @returns {Promise<void>}
 */
export const registerWebRoutes = async app => {
  // The worker needs a stable script URL and a scope outside the dashboard.
  const push = new Map();
  for (const name of [
    'worker.js',
    'manifest.webmanifest',
    '180.png',
    '192.png',
    '512.png',
  ]) {
    const body = await readFile(join(WEB_DIR, 'push', name));
    push.set(`/push/${name}`, toAsset(body, name));
  }
  app.get('/push/*', STATIC_ROUTE, serve(push, 'no-cache'));
  const vendor = await loadVendor();
  const ui = await loadUi();
  const assets = new Map([...ui, ...vendor]);
  const prefix = assetPrefix(assets);
  const importMap = importMapJson(prefix);
  const digest = hash('sha256', importMap, 'base64');
  const scriptHash = `'sha256-${digest}'`;
  const page = await loadPage(assets, { prefix, importMap });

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

  redirectPages(app);
  app.get('/integrations/git', async (request, reply) => {
    const incoming = new URL(request.url, 'https://dashboard.invalid');
    // A person's own sign-in ends on their profile, which every member has,
    // and says there why the host refused it.
    const own = incoming.searchParams.get('state')?.startsWith('vgs_');
    const keys = own
      ? ['state', 'code', 'error', 'error_description']
      : ['state', 'code'];
    const result = new URLSearchParams();
    for (const key of keys) {
      const value = incoming.searchParams.get(key);
      if (value) {
        result.set(key, value);
      }
    }
    const route = own ? 'profile' : 'integrations/git';

    return reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .redirect(`/#/${route}?${result}`);
  });

  app.get('/assets/:digest/*', STATIC_ROUTE, serveVersioned(assets, prefix));
  app.get('/ui/*', STATIC_ROUTE, serveUi(ui));
  app.get('/vendor/*', STATIC_ROUTE, serve(vendor, 'no-cache'));
  await registerApiReferenceRoutes(app);
};
