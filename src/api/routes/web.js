import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { notFound } from "../../core/errors.js";

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '../../modules.js' */

export const WEB_DIR = fileURLToPath(new URL("../../../web/", import.meta.url));
const IMPORT_MAP_MARKER = "<!--vespiary:importmap-->";

const CONTENT_TYPES = /** @type {Record<string, string>} */ ({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
});

/**
 * Browser modules served from node_modules under /vendor (no build step). `specifier` is the bare import the
 * dashboard and the vendored packages use; the import map points it at `path`.
 * @type {{ specifier: string | null, resolve: string, path: string, dir?: boolean }[]}
 */
export const VENDOR = [
  { specifier: "preact", resolve: "preact", path: "/vendor/preact.mjs" },
  { specifier: "preact/hooks", resolve: "preact/hooks", path: "/vendor/preact-hooks.mjs" },
  { specifier: "@preact/signals-core", resolve: "@preact/signals-core", path: "/vendor/signals-core.mjs" },
  { specifier: "@preact/signals", resolve: "@preact/signals", path: "/vendor/signals.mjs" },
  { specifier: "htm", resolve: "htm", path: "/vendor/htm.mjs" },
  { specifier: "uplot", resolve: "uplot/dist/uPlot.esm.js", path: "/vendor/uplot.mjs" },
  { specifier: null, resolve: "uplot/dist/uPlot.min.css", path: "/vendor/uplot.css" },
  // Multi-file ESM package: the whole directory of its entry point is served.
  {
    specifier: "@simplewebauthn/browser",
    resolve: "@simplewebauthn/browser",
    path: "/vendor/simplewebauthn/index.js",
    dir: true,
  },
];

/**
 * @typedef {object} Asset
 * @property {Buffer} body
 * @property {string} type
 * @property {string} etag
 */

/**
 * @param {Buffer | string} body
 * @param {string} file
 * @returns {Asset}
 */
function toAsset(body, file) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    body: buffer,
    type: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    etag: `"${createHash("sha256").update(buffer).digest("base64url").slice(0, 27)}"`,
  };
}

/**
 * @param {string} dir
 * @returns {Promise<string[]>} files below `dir`, recursively
 */
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

/** @returns {Promise<Map<string, Asset>>} URL path → asset */
async function loadVendor() {
  /** @type {Map<string, Asset>} */
  const assets = new Map();
  for (const entry of VENDOR) {
    const file = fileURLToPath(import.meta.resolve(entry.resolve));
    if (entry.dir) {
      const root = dirname(file);
      const prefix = entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
      const paths = await walk(root);
      for (const path of paths) {
        if (extname(path) !== ".js") continue;
        const body = await readFile(path);
        assets.set(`${prefix}${relative(root, path).split(sep).join("/")}`, toAsset(body, path));
      }
    } else {
      const body = await readFile(file);
      assets.set(entry.path, toAsset(body, entry.path));
    }
  }
  return assets;
}

/** @returns {Promise<Map<string, Asset>>} */
async function loadUi() {
  /** @type {Map<string, Asset>} */
  const assets = new Map();
  const paths = await walk(WEB_DIR);
  for (const path of paths) {
    const rel = relative(WEB_DIR, path).split(sep).join("/");
    if (rel === "index.html" || !CONTENT_TYPES[extname(path)]) continue;
    const body = await readFile(path);
    assets.set(`/ui/${rel}`, toAsset(body, path));
  }
  return assets;
}

/** The import map text exactly as it goes into the page (its SHA-256 is what the CSP allows). */
export function importMapJson() {
  const imports = Object.fromEntries(
    VENDOR.filter((entry) => entry.specifier !== null).map((entry) => [entry.specifier, entry.path]),
  );
  return JSON.stringify({ imports });
}

/**
 * Adds a hash source to `script-src` of an existing policy, leaving every other directive alone.
 * @param {string} policy
 * @param {string} source e.g. `'sha256-…'`
 */
export function allowScriptHash(policy, source) {
  const directives = policy
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const index = directives.findIndex((directive) => /^script-src(\s|$)/.test(directive));
  if (index === -1) directives.push(`script-src 'self' ${source}`);
  else directives[index] = `${directives[index]} ${source}`;
  return directives.join(";");
}

/**
 * @param {FastifyRequest} request
 * @param {FastifyReply} reply
 * @param {Asset} asset
 * @param {string} cacheControl
 */
function sendAsset(request, reply, asset, cacheControl) {
  reply.header("etag", asset.etag);
  reply.header("cache-control", cacheControl);
  if (request.headers["if-none-match"] === asset.etag) {
    reply.status(304);
    return reply.send();
  }
  reply.type(asset.type);
  return reply.send(asset.body);
}

/**
 * A page load revalidates some 40 modules; counted against the API's per-IP limit, a few reloads would lock the
 * dashboard out. The files are served from memory, so they skip the limiter.
 */
const STATIC_ROUTE = { config: { rateLimit: false } };

/**
 * @param {Map<string, Asset>} assets
 * @param {string} cacheControl
 */
const serve =
  (assets, cacheControl) => async (/** @type {FastifyRequest} */ request, /** @type {FastifyReply} */ reply) => {
    const path = request.url.split("?")[0] ?? "";
    const asset = assets.get(path);
    if (!asset) throw notFound(`no file ${path}`);
    return sendAsset(request, reply, asset, cacheControl);
  };

/**
 * The dashboard: `/` (the single page, with the import map inlined and allowed by hash so the CSP needs no
 * `unsafe-inline`), `/ui/*` (its modules and styles) and `/vendor/*` (Preact, htm, signals, uPlot and
 * SimpleWebAuthn straight from node_modules). Files are read once at start.
 * @param {FastifyInstance} app
 * @param {ModuleContext} _ctx
 */
export async function registerWebRoutes(app, _ctx) {
  const vendor = await loadVendor();
  const ui = await loadUi();
  const template = await readFile(join(WEB_DIR, "index.html"), "utf8");
  const importMap = importMapJson();
  const scriptHash = `'sha256-${createHash("sha256").update(importMap).digest("base64")}'`;
  const page = toAsset(
    template.replace(IMPORT_MAP_MARKER, `<script type="importmap">${importMap}</script>`),
    "index.html",
  );

  app.get("/", STATIC_ROUTE, async (request, reply) => {
    const policy = reply.getHeader("content-security-policy");
    if (typeof policy === "string") reply.header("content-security-policy", allowScriptHash(policy, scriptHash));
    return sendAsset(request, reply, page, "no-cache");
  });

  app.get("/ui/*", STATIC_ROUTE, serve(ui, "no-cache"));
  app.get("/vendor/*", STATIC_ROUTE, serve(vendor, "no-cache"));
}
