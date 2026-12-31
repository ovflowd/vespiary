import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { describe, it } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import { startTestDaemon } from '#test/daemon.mjs';

import { acceptedEncoding } from '../compression.mjs';
import { CREDENTIAL_ROUTE } from '../constants.mjs';

/** @import { IncomingHttpHeaders } from 'node:http' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Reads a path over the unix socket without decoding it, as `fetch` would.
 *
 * @param {TestDaemon} daemon - The daemon
 * @param {string} path - The path
 * @param {Record<string, string>} [headers] - Request headers
 * @returns {Promise<{ status?: number, headers: IncomingHttpHeaders, body: Buffer }>}
 * The raw answer
 */
const raw = async (daemon, path, headers = {}) => {
  const request = get({ socketPath: daemon.socket, path, headers });
  const [response] = await once(request, 'response');
  const chunks = await response.toArray();

  return {
    status: response.statusCode,
    headers: response.headers,
    body: Buffer.concat(chunks),
  };
};

/**
 * A daemon with enough jobs that their list is worth compressing.
 *
 * @returns {Promise<TestDaemon>} The daemon
 */
const busyDaemon = async () => {
  const daemon = await startTestDaemon();
  const project = await daemon.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: '/srv/demo',
  });

  for (let i = 0; i < 5; i++) {
    await daemon.services.queue.enqueue(
      { project: project.id, title: `Job ${i}`, prompt: 'Do it. '.repeat(80) },
      { by: 'test' }
    );
  }

  return daemon;
};

describe('content negotiation', () => {
  it('prefers brotli, honours q=0 and the wildcard', () => {
    assert.equal(acceptedEncoding('gzip, deflate, br'), 'br');
    assert.equal(acceptedEncoding('gzip, deflate'), 'gzip');
    assert.equal(acceptedEncoding('br;q=0, gzip;q=0.5'), 'gzip');
    assert.equal(acceptedEncoding('*'), 'br');
    assert.equal(acceptedEncoding('br;q=0, *;q=0.1'), 'gzip');
    assert.equal(acceptedEncoding('identity'), null);
    assert.equal(acceptedEncoding('gzip;q=0'), null);
    assert.equal(acceptedEncoding(''), null);
    assert.equal(acceptedEncoding(undefined), null);
  });

  it('reads a long header without delay', () => {
    const header = `br${' '.repeat(100_000)}x, gzip \t; q=1`;
    const start = performance.now();

    assert.equal(acceptedEncoding(header), 'gzip');

    const took = performance.now() - start;
    assert.ok(took < 1000, `took ${took} ms`);
  });
});

describe('compressed answers', () => {
  it('compresses a big JSON answer the client takes, and only then', async () => {
    await using daemon = await busyDaemon();
    const plain = await raw(daemon, '/api/v1/jobs');
    const brotli = await raw(daemon, '/api/v1/jobs', {
      'accept-encoding': 'gzip, br',
    });
    const gzipped = await raw(daemon, '/api/v1/jobs', {
      'accept-encoding': 'gzip',
    });

    assert.equal(plain.headers['content-encoding'], undefined);
    assert.match(String(plain.headers.vary), /accept-encoding/);
    assert.equal(brotli.headers['content-encoding'], 'br');
    assert.equal(gzipped.headers['content-encoding'], 'gzip');
    assert.deepEqual(brotliDecompressSync(brotli.body), plain.body);
    assert.deepEqual(gunzipSync(gzipped.body), plain.body);
    assert.ok(brotli.body.length * 3 < plain.body.length);
    assert.equal(
      Number(brotli.headers['content-length']),
      brotli.body.length,
      'the length is that of the compressed body'
    );
  });

  it('leaves small answers, errors and requests from other sites alone', async () => {
    await using daemon = await busyDaemon();
    const accept = { 'accept-encoding': 'br' };

    for (const [path, headers] of /** @type {const} */ ([
      ['/healthz', {}],
      [`/api/v1/${'nope'.repeat(500)}`, {}],
      ['/api/v1/jobs', { 'sec-fetch-site': 'cross-site' }],
      ['/api/v1/jobs', { 'sec-fetch-site': 'same-site' }],
    ])) {
      const answer = await raw(daemon, path, { ...accept, ...headers });
      assert.equal(answer.headers['content-encoding'], undefined, path);
    }

    const own = await raw(daemon, '/api/v1/jobs', {
      ...accept,
      'sec-fetch-site': 'same-origin',
    });
    assert.equal(own.headers['content-encoding'], 'br');
  });

  it('never compresses what can carry a credential', async () => {
    await using daemon = await startTestDaemon();
    const answer = await raw(daemon, '/api/v1/settings', {
      'accept-encoding': 'br',
    });

    assert.ok(answer.body.length > 1024);
    assert.equal(answer.headers['content-encoding'], undefined);

    for (const url of [
      '/api/v1/auth/state',
      '/api/v1/secrets/:id',
      '/api/v1/tokens',
      '/api/v1/login-sessions/:id/qr',
      '/api/v1/accounts/:id/login',
      '/api/v1/messaging/channels/:id/qr',
      '/api/v1/orchestrators/:id/pane',
      '/api/v1/cluster/leased',
      '/oauth/authorize',
      '/mcp',
    ]) {
      assert.match(url, CREDENTIAL_ROUTE);
    }

    for (const url of [
      '/api/v1/jobs',
      '/api/v1/approvals',
      '/api/v1/cluster/status',
      '/ui/*',
    ]) {
      assert.doesNotMatch(url, CREDENTIAL_ROUTE);
    }
  });

  it('streams events as they happen, uncompressed', async () => {
    await using daemon = await startTestDaemon();
    const request = get({
      socketPath: daemon.socket,
      path: '/api/v1/events',
      headers: { 'accept-encoding': 'gzip, br' },
    });
    const [response] = await once(request, 'response');
    const [first] = await once(response, 'data');

    assert.equal(response.headers['content-encoding'], undefined);
    assert.match(String(first), /^: connected/);
    request.destroy();
  });
});

describe('ETags of the big lists', () => {
  it('answers 304 until the list changes, whatever the encoding', async () => {
    await using daemon = await busyDaemon();

    for (const path of [
      '/api/v1/jobs?view=summary',
      '/api/v1/queue',
      '/api/v1/approvals',
      '/api/v1/notifications',
    ]) {
      const first = await raw(daemon, path, { 'accept-encoding': 'br' });
      const etag = String(first.headers.etag);
      assert.match(etag, /^W\/"[\w-]+"$/, path);

      const again = await raw(daemon, path, {
        'accept-encoding': 'gzip',
        'if-none-match': etag,
      });
      assert.equal(again.status, 304, path);
      assert.equal(again.body.length, 0);
      assert.equal(again.headers.etag, etag);
    }

    const { headers } = await raw(daemon, '/api/v1/jobs');
    const [job] = await daemon.services.jobs.list({ limit: 1 });
    assert.ok(job);
    await daemon.services.queue.cancel(job.id, { by: 'test' });
    const changed = await raw(daemon, '/api/v1/jobs', {
      'if-none-match': String(headers.etag),
    });

    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, headers.etag);
  });
});
