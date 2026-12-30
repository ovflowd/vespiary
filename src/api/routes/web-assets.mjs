import { hash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  acceptedEncoding,
  compress,
  matchesEtag,
  varyByEncoding,
} from '../compression.mjs';
import {
  COMPRESS_MIN_BYTES,
  COMPRESSIBLE_TYPE,
  ETAG_LENGTH,
} from '../constants.mjs';
import { isMarkdownVendor } from './markdown-assets.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Encoding } from '../compression.mjs' */

/** @typedef {{ body: Buffer, type: string, etag: string, packed: Map<Encoding, Promise<Buffer>> }} Asset */
/** @typedef {{ specifier: string | null, resolve: string, path: string, dir?: boolean }} VendorEntry */

export const WEB_DIR = join(import.meta.dirname, '../../../web/');

/** Shown instead of the import map in web/index.html. */
export const IMPORT_MAP_MARKER = '<!--vespiary:importmap-->';

/** @type {Record<string, string>} */
const CONTENT_TYPES = {
  '.md': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
};

/**
 * Browser modules served from node_modules under /vendor (no build step).
 * `specifier` is the bare import the dashboard and the vendored packages use;
 * the import map points it at `path`.
 *
 * @type {VendorEntry[]}
 */
export const VENDOR = [
  { specifier: 'preact', resolve: 'preact', path: '/vendor/preact.mjs' },
  {
    specifier: 'preact/hooks',
    resolve: 'preact/hooks',
    path: '/vendor/preact-hooks.mjs',
  },
  {
    specifier: '@preact/signals-core',
    resolve: '@preact/signals-core',
    path: '/vendor/signals-core.mjs',
  },
  {
    specifier: '@preact/signals',
    resolve: '@preact/signals',
    path: '/vendor/signals.mjs',
  },
  { specifier: 'htm', resolve: 'htm', path: '/vendor/htm.mjs' },
  {
    specifier: 'uplot',
    resolve: 'uplot/dist/uPlot.esm.js',
    path: '/vendor/uplot.mjs',
  },
  {
    specifier: null,
    resolve: 'uplot/dist/uPlot.min.css',
    path: '/vendor/uplot.css',
  },
  // Multi-file ESM package: the whole directory of its entry point is served.
  {
    specifier: '@simplewebauthn/browser',
    resolve: '@simplewebauthn/browser',
    path: '/vendor/simplewebauthn/index.js',
    dir: true,
  },
];

/**
 * Splits paths written with POSIX or Windows separators.
 * @param {string} path - A path relative to web/
 * @returns {string[]} Its components
 */
const pathParts = path => path.split(/[\\/]/);

/**
 * Whether a path below web/ belongs to the dashboard's tests, which live next
 * to its modules but are never served.
 *
 * @param {string} path - A path relative to web/
 * @returns {boolean} True inside a `__tests__` folder
 */
export const isTestPath = path => pathParts(path).includes('__tests__');

/**
 * Whether a path below web/ is in `vendor/`: other projects' builds, which
 * the routes that use them read on demand rather than at start.
 *
 * @param {string} path - A path relative to web/
 * @returns {boolean} True below `web/vendor`
 */
const isVendoredPath = path => pathParts(path)[0] === 'vendor';

/**
 * A path relative to a root, with forward slashes as URLs use.
 *
 * @param {string} root - The root directory
 * @param {string} path - A path below it
 * @returns {string} The URL-style relative path
 */
const urlPath = (root, path) => relative(root, path).split(sep).join('/');

/**
 * Wraps file contents as a servable asset with a content type and ETag.
 *
 * @param {Buffer | string} body - The contents
 * @param {string} file - The file name, whose extension picks the type
 * @returns {Asset} The asset
 */
export const toAsset = (body, file) => {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const digest = hash('sha256', buffer, 'base64url');

  return {
    body: buffer,
    type: CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    etag: `"${digest.slice(0, ETAG_LENGTH)}"`,
    packed: new Map(),
  };
};

/**
 * An asset's compressed body, made on the first request for it and kept. A
 * failure is not kept, so the next request tries again.
 *
 * @param {Asset} asset - The asset
 * @param {Encoding} encoding - The encoding
 * @returns {Promise<Buffer>} The compressed body
 */
const packedBody = async (asset, encoding) => {
  const packing =
    asset.packed.get(encoding) ?? compress(asset.body, encoding, 'once');

  asset.packed.set(encoding, packing);

  try {
    const body = await packing;

    return body;
  } catch (error) {
    asset.packed.delete(encoding);
    throw error;
  }
};

/**
 * Sends an asset, compressed when that helps and the client takes it, or 304
 * when the client's copy is current. Every encoding has an ETag of its own.
 *
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @param {{ asset: Asset, cacheControl: string }} options - What to send and
 * how long it may be cached
 * @returns {Promise<FastifyReply>} The sent reply
 */
export const sendAsset = async (request, reply, { asset, cacheControl }) => {
  const compressible =
    COMPRESSIBLE_TYPE.test(asset.type) &&
    asset.body.length >= COMPRESS_MIN_BYTES;
  const encoding = compressible
    ? acceptedEncoding(request.headers['accept-encoding'])
    : null;
  const etag = encoding
    ? asset.etag.replace(/"$/, `-${encoding}"`)
    : asset.etag;

  reply.header('etag', etag);
  reply.header('cache-control', cacheControl);

  if (compressible) {
    varyByEncoding(reply);
  }

  if (matchesEtag(request, etag)) {
    return reply.status(304).send();
  }

  reply.type(asset.type);

  if (!encoding) {
    return reply.send(asset.body);
  }

  const body = await packedBody(asset, encoding);

  return reply.header('content-encoding', encoding).send(body);
};

/**
 * Lists the files below a directory.
 *
 * @param {string} dir - The directory
 * @returns {Promise<string[]>} The files below it, recursively
 */
const walk = async dir => {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });

  return entries
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name));
};

/**
 * Reads every `.js` file of a vendored package's entry directory.
 *
 * @param {VendorEntry} entry - The vendored package
 * @param {string} file - Its resolved entry file
 * @returns {Promise<[string, Asset][]>} URL path and asset pairs
 */
const loadVendorDir = async (entry, file) => {
  const root = dirname(file);
  const prefix = entry.path.slice(0, entry.path.lastIndexOf('/') + 1);
  const paths = await walk(root);

  /** @type {[string, Asset][]} */
  const assets = [];

  for (const path of paths.filter(item => extname(item) === '.js')) {
    const body = await readFile(path);

    assets.push([`${prefix}${urlPath(root, path)}`, toAsset(body, path)]);
  }

  return assets;
};

/**
 * Reads the vendored browser modules.
 *
 * @returns {Promise<Map<string, Asset>>} The assets by URL path
 */
export const loadVendor = async () => {
  /** @type {Map<string, Asset>} */
  const assets = new Map();

  for (const entry of VENDOR) {
    const file = fileURLToPath(import.meta.resolve(entry.resolve));

    if (entry.dir) {
      const files = await loadVendorDir(entry, file);

      for (const [path, asset] of files) {
        assets.set(path, asset);
      }

      continue;
    }

    const body = await readFile(file);

    assets.set(entry.path, toAsset(body, entry.path));
  }

  return assets;
};

/**
 * Reads the dashboard's modules and styles, minus the page, the tests and
 * the vendored builds.
 *
 * @returns {Promise<Map<string, Asset>>} The assets by URL path under /ui/
 */
export const loadUi = async () => {
  /** @type {Map<string, Asset>} */
  const assets = new Map();
  const paths = await walk(WEB_DIR);

  for (const path of paths) {
    const rel = urlPath(WEB_DIR, path);
    const served =
      rel !== 'index.html' &&
      !rel.startsWith('push/') &&
      !isTestPath(rel) &&
      (!isVendoredPath(rel) || isMarkdownVendor(rel)) &&
      CONTENT_TYPES[extname(path)];

    if (served) {
      const body = await readFile(path);

      assets.set(`/ui/${rel}`, toAsset(body, path));
    }
  }

  const changelog = await readFile(join(WEB_DIR, '../CHANGELOG.md'));
  assets.set('/ui/CHANGELOG.md', toAsset(changelog, 'CHANGELOG.md'));
  const guide = await readFile(join(WEB_DIR, '../docs/markdown.md'));
  assets.set('/ui/help/markdown.md', toAsset(guide, 'markdown.md'));
  return assets;
};

/**
 * The URL prefix of the installed files, which changes with any of them: a
 * browser may keep what is below it for good.
 *
 * @param {Map<string, Asset>} assets - Every asset by its plain URL path
 * @returns {string} Such as `/assets/3fV0…`
 */
export const assetPrefix = assets => {
  const names = [...assets.keys()].toSorted();
  const digest = hash(
    'sha256',
    names.map(name => `${name} ${assets.get(name)?.etag}`).join('\n'),
    'base64url'
  );

  return `/assets/${digest.slice(0, ETAG_LENGTH)}`;
};

/**
 * The import map text exactly as it goes into the page (its SHA-256 is what
 * the CSP allows).
 *
 * @param {string} [prefix] - Put before every path
 * @returns {string} The import map JSON
 */
export const importMapJson = (prefix = '') => {
  const imports = Object.fromEntries(
    VENDOR.filter(entry => entry.specifier !== null).map(entry => [
      entry.specifier,
      `${prefix}${entry.path}`,
    ])
  );

  return JSON.stringify({ imports });
};

/** A static import or re-export of a module, minified or not. */
const STATIC_IMPORT =
  /(?:^|[;}\n])\s*(?:(?:import|export)\b[^"'`;()]*?\bfrom|import)\s*["']([^"'\n]+)["']/g;

/** A stylesheet's `@import`. */
const STYLE_IMPORT = /@import\s+(?:url\()?["']([^"'\n]+)["']/g;

/**
 * What a module or stylesheet loads before it can run, as plain URL paths.
 *
 * @param {string} path - Its own path
 * @param {Asset} asset - Its contents
 * @returns {string[]} The paths, in source order
 */
const importsOf = (path, asset) => {
  const style = asset.type.startsWith('text/css');
  const found = asset.body
    .toString('utf8')
    .matchAll(style ? STYLE_IMPORT : STATIC_IMPORT);

  return Array.from(found, match => {
    const specifier = match[1] ?? '';
    const vendored = VENDOR.find(entry => entry.specifier === specifier);

    return vendored?.path ?? posix.join(posix.dirname(path), specifier);
  });
};

/**
 * Everything an entry file loads through static imports, itself first, level
 * by level: what the browser would find one round trip after another.
 *
 * @param {Map<string, Asset>} assets - Every asset by its plain URL path
 * @param {string} entry - The entry's path
 * @returns {string[]} The paths, each once
 */
const importGraph = (assets, entry) => {
  const seen = new Set([entry]);

  // A set visits what is added to it while it is walked.
  for (const path of seen) {
    const asset = assets.get(path);

    for (const target of asset ? importsOf(path, asset) : []) {
      if (assets.has(target)) {
        seen.add(target);
      }
    }
  }

  return [...seen];
};

/**
 * The links that make the browser fetch the whole import graph at once.
 *
 * @param {Map<string, Asset>} assets - Every asset by its plain URL path
 * @param {string} prefix - Put before every path
 * @returns {string} The `<link>` tags
 */
export const preloadLinks = (assets, prefix) => {
  const styles = importGraph(assets, '/ui/css/app.css').map(
    path => `<link rel="preload" as="style" href="${prefix}${path}" />`
  );
  const modules = importGraph(assets, '/ui/js/main.mjs').map(
    path => `<link rel="modulepreload" href="${prefix}${path}" />`
  );

  return [...styles, ...modules].join('\n    ');
};
