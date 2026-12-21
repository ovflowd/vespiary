import { hash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ETAG_LENGTH } from '../constants.mjs';
import { isMarkdownVendor } from './markdown-assets.mjs';

/** @typedef {{ body: Buffer, type: string, etag: string }} Asset */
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
 * Whether a path below web/ belongs to the dashboard's tests, which live next
 * to its modules but are never served.
 *
 * @param {string} path - A path relative to web/
 * @returns {boolean} True inside a `__tests__` folder
 */
export const isTestPath = path => path.split(/[\\/]/).includes('__tests__');

/**
 * Whether a path below web/ is in `vendor/`: other projects' builds, which
 * the routes that use them read on demand rather than at start.
 *
 * @param {string} path - A path relative to web/
 * @returns {boolean} True below `web/vendor`
 */
const isVendoredPath = path => path.split(/[\\/]/)[0] === 'vendor';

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
  };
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
 * The import map text exactly as it goes into the page (its SHA-256 is what
 * the CSP allows).
 *
 * @returns {string} The import map JSON
 */
export const importMapJson = () => {
  const imports = Object.fromEntries(
    VENDOR.filter(entry => entry.specifier !== null).map(entry => [
      entry.specifier,
      entry.path,
    ])
  );

  return JSON.stringify({ imports });
};
