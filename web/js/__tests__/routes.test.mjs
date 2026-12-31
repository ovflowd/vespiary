import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { init as lexerReady, parse } from 'es-module-lexer/minimal';

import { createAuthModule } from '#api/auth/index.mjs';
import {
  assetPrefix,
  loadUi,
  loadVendor,
  toAsset,
  VENDOR,
} from '#api/routes/web-assets.mjs';
import { createApiServer } from '#api/server.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { apiCalls, webFiles } from '#test/web-sources.mjs';

import { loadCluster } from '../lib/node-stats.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let daemon;

before(async () => {
  daemon = await startTestDaemon({
    modules: [createAuthModule(), createClusterModule()],
  });
});

after(async () => {
  await daemon.stop();
});

describe('API paths used by the dashboard', () => {
  it('every call has a route with that method', async () => {
    // Routes of every module, mounted without starting any of them: nothing
    // connects, spawns or samples.
    const server = await createApiServer({
      ctx: daemon.daemon.ctx,
      modules: createDefaultModules(),
    });
    try {
      /**
       * @param {string} method @param {string} path
       * @returns {Promise<boolean>} Whether the request reached the configured route.
       */
      const routed = async (method, path) => {
        const response = await server.app.inject({
          method: /** @type {any} */ (method),
          url: `/api/v1${path}`,
        });
        const body = response.headers['content-type']?.includes('json')
          ? response.json()
          : null;
        return !(
          response.statusCode === 404 &&
          String(body?.error?.message ?? '').startsWith('no route for')
        );
      };
      const missingRoute = await routed('GET', '/no-such-thing');
      assert.equal(missingRoute, false, 'the probe detects a missing route');
      const wrongMethod = await routed('DELETE', '/status');
      assert.equal(wrongMethod, false, 'the probe distinguishes methods');

      const files = await webFiles();
      const { calls } = apiCalls(files);
      const missing = [];
      for (const call of calls) {
        const ok = await routed(call.method, call.path);
        if (!ok) {
          missing.push(
            `${call.method} ${call.path} (${call.file}:${call.line})`
          );
        }
      }
      assert.deepEqual(missing, [], 'dashboard calls without a route');
    } finally {
      await server.app.close();
    }
  });
});

/** The URL prefix of a build with one module's text.
 * @param {string} body - The text
 * @returns {string} The URL prefix of a build with one module's text.
 */
const prefix = body =>
  assetPrefix(
    new Map([
      ['/ui/a.mjs', toAsset(body, 'a.mjs')],
      ['/ui/b.mjs', toAsset('b', 'b.mjs')],
    ])
  );

describe('dashboard serving', () => {
  it('GET / injects the import map and allows exactly its hash', async () => {
    const response = await daemon.httpFetch('/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    const page = await response.text();
    const found = /<script type="importmap">([\s\S]*?)<\/script>/.exec(page);
    assert.ok(found, 'import map is inlined');
    const map = JSON.parse(found[1]);
    for (const entry of VENDOR) {
      if (entry.specifier) {
        assert.match(
          map.imports[entry.specifier],
          /^\/assets\/[\w-]{27}\/vendor\//,
          entry.specifier
        );
        assert.ok(map.imports[entry.specifier].endsWith(entry.path));
      }
    }
    const hash = createHash('sha256').update(found[1]).digest('base64');
    const policy = response.headers.get('content-security-policy') ?? '';
    const scriptSrc =
      policy
        .split(';')
        .find((/** @type {string} */ directive) =>
          directive.trim().startsWith('script-src')
        ) ?? '';
    assert.ok(scriptSrc.includes(`'sha256-${hash}'`), scriptSrc);
    assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/);
    assert.doesNotMatch(policy, /style-src[^;]*unsafe-inline/);
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  });

  it('serves Mermaid in an opaque sandbox with a frame-only style exception', async () => {
    const frame = await daemon.httpFetch(
      '/ui/js/components/markdown/diagram-frame.html'
    );
    assert.equal(frame.status, 200);
    const policy = frame.headers.get('content-security-policy') ?? '';
    assert.match(policy, /sandbox allow-scripts/);
    assert.match(policy, /frame-ancestors 'self'/);
    assert.match(policy, /default-src 'none'/);
    assert.doesNotMatch(
      policy,
      /allow-same-origin|unsafe-eval|script-src[^;]*unsafe-inline/
    );
    const bundle = await daemon.httpFetch('/ui/vendor/mermaid/mermaid.mjs');
    assert.equal(bundle.status, 200);
    assert.equal(bundle.headers.get('access-control-allow-origin'), '*');
    const page = await daemon.httpFetch('/');
    assert.equal(page.headers.get('access-control-allow-origin'), null);
    assert.doesNotMatch(
      page.headers.get('content-security-policy') ?? '',
      /unsafe-inline/
    );
  });

  it('every asset the page and the import map reference is served', async () => {
    const index = await daemon.httpFetch('/');
    const page = await index.text();
    const urls = new Set(
      [...page.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(found => found[1])
    );
    const map = JSON.parse(
      /<script type="importmap">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? '{}'
    );
    for (const url of Object.values(map.imports)) {
      urls.add(/** @type {string} */ (url));
    }
    assert.ok(urls.size > 300);
    for (const url of urls) {
      const response = await daemon.httpFetch(url);
      assert.equal(response.status, 200, url);
      assert.ok(response.headers.get('etag'), `${url} has an etag`);
      assert.equal(
        response.headers.get('cache-control'),
        ['/push/manifest.webmanifest', '/push/180.png'].includes(url)
          ? 'no-cache'
          : 'public, max-age=31536000, immutable',
        url
      );
      await response.arrayBuffer();
    }
  });

  it("GET / is revalidated with its ETag and keeps the import map's hash in the CSP", async () => {
    const first = await daemon.httpFetch('/');
    const etag = first.headers.get('etag') ?? '';
    await first.text();
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    const again = await daemon.httpFetch('/', {
      headers: { 'if-none-match': etag },
    });
    assert.equal(again.status, 304);
    assert.match(
      again.headers.get('content-security-policy') ?? '',
      /script-src[^;]*'sha256-/
    );
    await again.arrayBuffer();
  });

  it('a signed-in browser may keep the files, but only under the current build', async () => {
    const page = await daemon.httpFetch('/');
    const text = await page.text();
    const url = /src="(\/assets\/[^"]+main\.mjs)"/.exec(text)?.[1] ?? '';
    const { token } = await daemon.services.tokens.create({
      label: 'reader',
      role: 'observer',
    });
    const kept = await daemon.httpFetch(url, { token });
    const old = await daemon.httpFetch('/assets/older/ui/js/main.mjs');
    const plain = await daemon.httpFetch('/ui/js/main.mjs');
    const bodies = await Promise.all([kept.text(), old.text(), plain.text()]);

    assert.match(kept.headers.get('cache-control') ?? '', /immutable/);
    assert.equal(old.status, 200, 'a page opened before an update goes on');
    assert.equal(old.headers.get('cache-control'), 'no-cache');
    assert.equal(new Set(bodies).size, 1);
    const missing = await daemon.httpFetch('/assets/older/ui/nope.mjs');
    assert.equal(missing.status, 404);
    await missing.text();
  });

  it('changes the URL of the files with any of them', () => {
    assert.equal(prefix('one'), prefix('one'));
    assert.notEqual(prefix('one'), prefix('two'));
  });

  it('preloads exactly what the entry module imports, after the import map', async () => {
    const response = await daemon.httpFetch('/');
    const page = await response.text();
    const preloaded = Array.from(
      page.matchAll(
        /<link rel="modulepreload" href="\/assets\/[^/]+([^"]+)" \/>/g
      ),
      found => found[1] ?? ''
    );
    const ui = await loadUi();
    const vendor = await loadVendor();
    const assets = new Map([...ui, ...vendor]);
    const expected = new Set(['/ui/js/main.mjs']);
    await lexerReady;
    for (const path of expected) {
      const [imports] = parse(assets.get(path)?.body.toString() ?? '');
      for (const { n: name, d: dynamic } of imports) {
        if (name && dynamic === -1) {
          const mapped = VENDOR.find(entry => entry.specifier === name)?.path;
          expected.add(mapped ?? posix.join(posix.dirname(path), name));
        }
      }
    }

    assert.deepEqual(preloaded.toSorted(), [...expected].toSorted());
    assert.ok(
      page.indexOf('type="importmap"') < page.indexOf('rel="modulepreload"')
    );
    assert.match(page, /rel="preload" as="style" href="[^"]+memory\.css"/);
    const inline = page.match(/<script(?![^>]*\bsrc=)[^>]*>/g);
    assert.equal(inline?.length, 1, 'only the import map is inline');
  });

  it('serves files compressed, with an ETag per encoding', async () => {
    const plain = await daemon.httpFetch('/ui/css/app.css', {
      headers: { 'accept-encoding': 'identity' },
    });
    const packed = await daemon.httpFetch('/ui/css/app.css', {
      headers: { 'accept-encoding': 'br' },
    });
    const etag = packed.headers.get('etag') ?? '';
    const again = await daemon.httpFetch('/ui/css/app.css', {
      headers: { 'accept-encoding': 'br', 'if-none-match': etag },
    });
    const texts = await Promise.all([plain.text(), packed.text()]);

    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal(packed.headers.get('content-encoding'), 'br');
    assert.match(packed.headers.get('vary') ?? '', /accept-encoding/);
    assert.notEqual(etag, plain.headers.get('etag'));
    assert.equal(again.status, 304);
    assert.equal(texts[0], texts[1]);
    await again.arrayBuffer();
  });

  it('modules are served as JavaScript, revalidated with ETags', async () => {
    const response = await daemon.httpFetch('/ui/js/main.mjs');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /javascript/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    const etag = response.headers.get('etag') ?? '';
    await response.text();
    const again = await daemon.httpFetch('/ui/js/main.mjs', {
      headers: { 'if-none-match': etag },
    });
    assert.equal(again.status, 304);
  });

  it('.mjs modules are served as text/javascript, as browsers require for module scripts', async () => {
    const files = await webFiles();
    const modules = files.filter(entry => entry.file.endsWith('.mjs'));
    assert.ok(modules.length > 0);
    for (const { file } of modules) {
      const response = await daemon.httpFetch(`/ui/${file}`);
      assert.equal(response.status, 200, file);
      assert.equal(
        response.headers.get('content-type'),
        'text/javascript; charset=utf-8',
        file
      );
      await response.arrayBuffer();
    }
    const vendored = await daemon.httpFetch('/vendor/preact.mjs');
    assert.equal(
      vendored.headers.get('content-type'),
      'text/javascript; charset=utf-8'
    );
    await vendored.arrayBuffer();
  });

  it("the dashboard's own tests are never served", async () => {
    for (const path of [
      '/ui/js/__tests__/routes.test.mjs',
      '/ui/js/lib/__tests__/html.test.mjs',
      '/ui/__tests__/css.test.mjs',
    ]) {
      const response = await daemon.httpFetch(path);
      assert.equal(response.status, 404, path);
      await response.arrayBuffer();
    }
  });

  it('page loads do not count against the API rate limit', async () => {
    const first = await daemon.httpFetch('/vendor/preact.mjs');
    const etag = first.headers.get('etag') ?? '';
    await first.arrayBuffer();
    const statuses = new Set();
    for (let i = 0; i < 650; i++) {
      const response = await daemon.httpFetch('/vendor/preact.mjs', {
        headers: { 'if-none-match': etag },
      });
      statuses.add(response.status);
      await response.arrayBuffer();
    }
    assert.deepEqual([...statuses], [304]);
  });

  it('unknown and traversal paths are 404', async () => {
    for (const path of [
      '/ui/nope.js',
      '/ui/../package.json',
      '/ui/%2e%2e/package.json',
      '/vendor/nope.js',
    ]) {
      const response = await daemon.httpFetch(path);
      assert.equal(response.status, 404, path);
      const body = await response.json();
      assert.equal(body.error.code, 'E_NOT_FOUND', path);
    }
  });
});

/**
 * Runs `fn` with the dashboard's fetch going to the daemon over its admin
 * socket.
 *
 * @template T
 * @param {() => Promise<T>} fn - Code that calls the dashboard's api
 * @returns {Promise<T>} What `fn` returns
 */
const asDashboard = async fn => {
  const original = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (
    (url, init) =>
      daemon.adminFetch(String(url), {
        method: init?.method,
        headers: /** @type {Record<string, string>} */ (init?.headers),
      })
  );
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
};

describe('data behind the dashboard', () => {
  it('the cluster view takes the leader from the lease and lists the jobs each node holds', async () => {
    const { services } = daemon;
    const nodeId = daemon.daemon.ctx.nodeId;
    await services.projects.create({
      name: 'web-nodes',
      sourceKind: 'path',
      source: '/srv/web-nodes',
    });
    const job = await services.queue.enqueue(
      { project: 'web-nodes', title: 'held', prompt: 'x' },
      { by: 'test' }
    );
    await services.queue.lease({ nodeId });
    try {
      const cluster = await asDashboard(() =>
        loadCluster(new AbortController().signal)
      );
      const self = cluster.nodes.find(node => node.id === nodeId);
      assert.ok(self, 'the serving node is listed');
      assert.equal(self.leader, true);
      assert.equal(self.health, 'online');
      assert.deepEqual(
        self.jobs.map((/** @type {any} */ held) => held.id),
        [job.id]
      );
      assert.equal(cluster.leader?.nodeId, nodeId);
    } finally {
      await services.queue.cancel(job.id, { by: 'test' });
    }
  });

  it('rejects recent event limits out of range', async () => {
    for (const limit of [0, 101]) {
      const response = await daemon.adminFetch(
        `/api/v1/events/recent?limit=${limit}`
      );
      assert.equal(response.status, 400);
    }
  });

  it("recent events seed the activity feed, newest first, in the stream's shape", async () => {
    const { eventsLog } = daemon.services;
    for (let i = 0; i < 9; i++) {
      await eventsLog.append('alert', {
        data: { level: 'info', text: 'older' },
      });
    }
    await eventsLog.append('alert', { data: { level: 'info', text: 'first' } });
    await eventsLog.append('alert', {
      data: { level: 'info', text: 'second' },
    });
    const response = await daemon.adminFetch(
      '/api/v1/events/recent?types=alert,job.queued&limit=10'
    );
    assert.equal(response.status, 200);
    const { events, next } = await response.json();
    assert.equal(events.length, 10);
    assert.equal(typeof next, 'string');
    assert.notEqual(next, String(events.at(-1).id));
    assert.deepEqual(
      events
        .slice(0, 2)
        .map((/** @type {any} */ event) => [event.type, event.data.text]),
      [
        ['alert', 'second'],
        ['alert', 'first'],
      ]
    );
    assert.ok(events[0].id > events[1].id);
    assert.deepEqual(Object.keys(events[0]).toSorted(), [
      'at',
      'category',
      'data',
      'id',
      'level',
      'nodeId',
      'subject',
      'type',
    ]);
  });
});

it('serves the push worker only at its narrow, revalidated URL', async () => {
  const worker = await daemon.httpFetch('/push/worker.js');
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get('content-type') ?? '', /javascript/);
  assert.equal(worker.headers.get('cache-control'), 'no-cache');
  assert.equal(worker.headers.get('service-worker-allowed'), null);
  const unknown = await daemon.httpFetch('/push/devices');
  assert.equal(unknown.status, 404);
  const versioned = await daemon.httpFetch('/assets/old/ui/push/worker.js');
  assert.equal(versioned.status, 404);
});

it('links a standalone manifest and correctly sized PNGs', async () => {
  const response = await daemon.httpFetch('/');
  const page = await response.text();
  assert.match(page, /rel="manifest" href="\/push\/manifest.webmanifest"/);
  assert.match(page, /rel="apple-touch-icon" href="\/push\/180.png"/);
  const manifest = await daemon.httpFetch('/push/manifest.webmanifest');
  assert.match(manifest.headers.get('content-type') ?? '', /manifest\+json/);
  const { id, start_url, scope, display, icons } = await manifest.json();
  assert.deepEqual(
    [id, start_url, scope, display],
    ['/', '/', '/', 'standalone']
  );
  for (const size of [180, 192, 512]) {
    const src = `/push/${size}.png`;
    if (size !== 180) {
      assert.ok(
        icons.some(
          (/** @type {any} */ icon) =>
            icon.src === src &&
            icon.sizes === `${size}x${size}` &&
            icon.type === 'image/png'
        )
      );
    }
    const png = await daemon.httpFetch(src);
    const bytes = await png.arrayBuffer();
    const data = new DataView(bytes);
    assert.deepEqual([data.getUint32(16), data.getUint32(20)], [size, size]);
  }
});
