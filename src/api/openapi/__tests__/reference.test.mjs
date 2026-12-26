import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';

import { allowSource } from '#api/csp.mjs';
import { WEB_DIR } from '#api/routes/web-assets.mjs';
import { buildApi } from '#test/in-process-api.mjs';

import {
  DOCUMENT_PATH,
  REDOC_FILE,
  REDOC_PATH,
  REFERENCE_PATH,
} from '../constants.mjs';
import { referencePolicy } from '../routes.mjs';

/** @import { Response } from 'light-my-request' */

/** @type {Awaited<ReturnType<typeof buildApi>>} */
let api;

/** @type {Record<string, string>} */
const tokens = {};

before(async () => {
  api = await buildApi();

  for (const role of /** @type {const} */ (['observer', 'agent'])) {
    const created = await api.services.tokens.create({ label: role, role });

    tokens[role] = `Bearer ${created.token}`;
  }
});

after(() => api[Symbol.asyncDispose]());

/**
 * GETs a path of the API.
 *
 * @param {string} url - The path
 * @param {string} [authorization] - An `Authorization` header
 * @param {Record<string, string>} [headers] - Other headers
 * @returns {Promise<Response>} The response
 */
const get = (url, authorization, headers = {}) =>
  api.server.app.inject({
    method: 'GET',
    url,
    headers: authorization ? { authorization, ...headers } : headers,
  });

it('redirects an approval notice to the dashboard without serving approval data', async () => {
  const response = await get('/approvals/K7QF');
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/#/approvals?ref=K7QF');
  assert.equal(response.body, '');

  const invalid = await get('/approvals/K7QF%2F');
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.headers.location, undefined);
});

describe('the API reference at /api/docs', () => {
  it('sends a browser without a session to the dashboard to sign in', async () => {
    const response = await get(REFERENCE_PATH);

    assert.equal(response.statusCode, 303);
    assert.equal(response.headers.location, '/');
  });

  it('is for the read roles only', async () => {
    for (const path of [REFERENCE_PATH, DOCUMENT_PATH, REDOC_PATH]) {
      const refused = await get(path, tokens.agent);

      assert.equal(refused.statusCode, 403, path);
    }

    for (const path of [DOCUMENT_PATH, REDOC_PATH]) {
      const anonymous = await get(path);

      assert.equal(anonymous.statusCode, 401, path);
    }
  });

  it('serves the page with a fresh style nonce, and no inline script', async () => {
    const first = await get(REFERENCE_PATH, tokens.observer);
    const second = await get(REFERENCE_PATH, tokens.observer);
    const nonce = /property="csp-nonce" content="([^"]+)"/.exec(
      first.body
    )?.[1];
    const policy = String(first.headers['content-security-policy']);

    assert.equal(first.statusCode, 200);
    assert.match(String(first.headers['content-type']), /^text\/html/);
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.ok(nonce);
    assert.ok(!second.body.includes(nonce), 'the nonce repeats');
    assert.ok(policy.includes(`style-src 'self' 'nonce-${nonce}'`), policy);
    assert.match(policy, /script-src 'self'(;|$)/);
    assert.doesNotMatch(policy, /blob:/);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    assert.doesNotMatch(first.body, /<script>|<script(?![^>]*\bsrc=)/);
    // Without scripts, the page points at the document itself.
    assert.match(first.body, new RegExp(`<noscript>.+href="${DOCUMENT_PATH}"`));
  });

  it('starts the vendored Redoc on the OpenAPI document, without telemetry', async () => {
    const script = await get(
      `${REFERENCE_PATH}/reference.mjs`,
      tokens.observer
    );
    const redoc = await get(REDOC_PATH, tokens.observer);

    assert.equal(script.statusCode, 200);
    assert.match(script.body, new RegExp(`from '${REDOC_PATH}'`));
    assert.match(script.body, new RegExp(`init\\('${DOCUMENT_PATH}'`));
    assert.match(script.body, /disableTelemetry: true/);
    assert.equal(redoc.statusCode, 200);
    assert.match(String(redoc.headers['content-type']), /^text\/javascript/);
  });

  it('serves Redoc on demand, gzipped when the client takes it', async () => {
    const file = await readFile(join(WEB_DIR, REDOC_FILE));
    const plain = await get(REDOC_PATH, tokens.observer);
    const gzipped = await get(REDOC_PATH, tokens.observer, {
      'accept-encoding': 'gzip, br',
    });
    const cached = await get(REDOC_PATH, tokens.observer, {
      'accept-encoding': 'gzip',
      'if-none-match': String(gzipped.headers.etag),
    });
    const dashboard = await get(`/ui/${REDOC_FILE}`);

    assert.equal(plain.headers['content-encoding'], undefined);
    assert.ok(plain.rawPayload.equals(file));
    assert.equal(gzipped.headers['content-encoding'], 'gzip');
    assert.equal(gzipped.headers.vary, 'accept-encoding');
    assert.notEqual(gzipped.headers.etag, plain.headers.etag);
    assert.ok(gunzipSync(gzipped.rawPayload).equals(file));
    assert.equal(cached.statusCode, 304);
    assert.equal(dashboard.statusCode, 404, 'not kept with the dashboard');
  });

  it('serves plain Redoc when gzip is explicitly refused', async () => {
    const plain = await get(REDOC_PATH, tokens.observer);
    const refused = await get(REDOC_PATH, tokens.observer, {
      'accept-encoding': 'gzip;q=0, br;q=0, *;q=1',
    });

    assert.equal(refused.statusCode, 200);
    assert.equal(refused.headers['content-encoding'], undefined);
    assert.equal(refused.headers.etag, plain.headers.etag);
    assert.deepEqual(refused.rawPayload, plain.rawPayload);
  });

  it('uses a distinct tag when the shared compression hook serves Brotli', async () => {
    const plain = await get(REDOC_PATH, tokens.observer);
    const brotli = await get(REDOC_PATH, tokens.observer, {
      'accept-encoding': 'gzip;q=0, br',
      'if-none-match': String(plain.headers.etag),
    });

    assert.equal(brotli.statusCode, 200);
    assert.equal(brotli.headers['content-encoding'], 'br');
    assert.notEqual(brotli.headers.etag, plain.headers.etag);
  });

  it('revalidates Redoc against a weak tag in a list or a wildcard', async () => {
    const headers = { 'accept-encoding': 'gzip' };
    const gzipped = await get(REDOC_PATH, tokens.observer, headers);
    const etag = String(gzipped.headers.etag);

    for (const known of [`"other", W/${etag}`, '*']) {
      const cached = await get(REDOC_PATH, tokens.observer, {
        ...headers,
        'if-none-match': known,
      });

      assert.equal(cached.statusCode, 304, known);
      assert.equal(cached.headers.etag, etag);
      assert.equal(cached.body, '');
    }

    const differentEncoding = await get(REDOC_PATH, tokens.observer, {
      'if-none-match': etag,
    });
    assert.equal(differentEncoding.statusCode, 200);
  });

  it('serves the OpenAPI document of this daemon, with itself as the server', async () => {
    const response = await get(DOCUMENT_PATH, tokens.observer);
    const document = response.json();

    assert.equal(response.statusCode, 200);
    assert.equal(document.openapi, '3.1.1');
    assert.ok(document.paths['/api/v1/queue'].post);
    assert.deepEqual(
      document.servers.map(
        (/** @type {{ url: string }} */ server) => server.url
      ),
      ['/']
    );
  });
});

it('documents the OpenAPI operation summary on its own field', async () => {
  const types = await readFile(
    new URL('../types.d.ts', import.meta.url),
    'utf8'
  );

  assert.match(
    types,
    /\/\*\* A short sentence for the sidebar, without a final period\. \*\/\s+summary: string;/
  );
});

describe('the reference policy', () => {
  it('adds only the style nonce to the dashboard policy', () => {
    const policy = "default-src 'self';style-src 'self';script-src 'self'";

    assert.equal(
      referencePolicy(policy, 'abc'),
      "default-src 'self';style-src 'self' 'nonce-abc';script-src 'self'"
    );
    assert.equal(
      allowSource("script-src 'self'", 'script-src', "'sha256-x'"),
      "script-src 'self' 'sha256-x'"
    );
  });
});

describe('the vendored Redoc', () => {
  it('matches the SHA-256 sums scripts/vendor-redoc.mjs recorded', async () => {
    const dir = join(WEB_DIR, 'vendor', 'redoc');
    const text = await readFile(join(dir, 'vendor.json'), 'utf8');
    const manifest = JSON.parse(text);

    assert.equal(manifest.package, 'redoc');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

    for (const [name, sum] of Object.entries(manifest.sha256)) {
      const bytes = await readFile(join(dir, name));

      assert.equal(hash('sha256', bytes), sum, name);
    }
  });

  it('loads nothing from Redocly: its logo is a word', async () => {
    const bundle = await readFile(join(WEB_DIR, REDOC_FILE), 'utf8');

    assert.doesNotMatch(bundle, /cdn\.redoc\.ly/);
  });
});
