import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { WebSocket } from 'ws';

import {
  LIVE_KEY_PROTOCOL,
  LIVE_PATH,
  LIVE_PROTOCOL,
  PAGE_KEY_HEADER,
  VIEW_KEY_HEADER,
} from '#api/constants.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;

/**
 * Signs a new person in.
 *
 * @param {string} name - Their name
 * @param {('owner' | 'member')[]} [roles] - What they are
 * @returns {Promise<{ id: string, sessionId: string, cookie: string, key: string, view: string, headers: Record<string, string> }>}
 * The person and what their browser holds
 */
const enter = async (name, roles = ['owner']) => {
  const { id } = await d.services.people.create({ name, roles });
  const { sessionId, headers } = await signIn(d, id);
  const { key, view } = d.services.webSessions.browserKeys(sessionId);

  return { id, sessionId, cookie: headers.cookie, key, view, headers };
};

/**
 * @param {string} path - Below the daemon's address
 * @param {RequestInit} [init] - The request
 * @returns {Promise<number>} The answer's status
 */
const statusOf = async (path, init) => {
  const response = await d.httpFetch(path, init);
  await response.body?.cancel();

  return response.status;
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
});
after(() => d.stop());

describe('a session cookie without what the dashboard page holds', () => {
  it('signs in nothing, from this port or another', async () => {
    const { cookie, headers } = await enter('Ada');
    const elsewhere = 'http://localhost:1';
    /** @type {Record<string, string>[]} */
    const without = [
      { cookie },
      { cookie, origin: headers.origin ?? '' },
      { cookie, origin: elsewhere },
      { cookie, [PAGE_KEY_HEADER]: 'wrong' },
    ];
    for (const sent of without) {
      for (const [method, path] of [
        ['GET', '/api/v1/tokens'],
        ['GET', '/api/v1/events'],
        ['GET', '/api/v1/audit/stream'],
        ['POST', '/api/v1/tokens'],
        ['POST', '/mcp'],
      ]) {
        const status = await statusOf(path ?? '', { method, headers: sent });
        assert.equal(status, 401, `${method} ${path} ${JSON.stringify(sent)}`);
      }
    }
    const withKey = await statusOf('/api/v1/tokens', { headers });
    assert.equal(withKey, 200);
    const unknown = await statusOf('/api/v1/no-such-route', {
      headers: { cookie },
    });
    assert.equal(unknown, 404);
  });

  it('learns neither key and stays as it was', async () => {
    const { cookie, headers, key } = await enter('Grace');
    const state = await d.httpFetch('/api/v1/auth/state', {
      headers: { cookie },
    });
    const seen = await state.json();
    assert.equal(/** @type {any} */ (seen).authenticated, false);
    assert.equal(state.headers.get(PAGE_KEY_HEADER), null);
    assert.equal(state.headers.get(VIEW_KEY_HEADER), null);

    const own = await d.httpFetch('/api/v1/auth/state', { headers });
    await own.body?.cancel();
    assert.equal(own.headers.get(PAGE_KEY_HEADER), key);
  });

  it('can neither end the session nor, from another port, drop its cookie', async () => {
    const { cookie, headers } = await enter('Lin');
    const refused = await d.httpFetch('/api/v1/auth/logout', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost:1' },
    });
    await refused.body?.cancel();
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.headers.getSetCookie(), []);
    const still = await statusOf('/api/v1/tokens', { headers });
    assert.equal(still, 200);

    const out = await statusOf('/api/v1/auth/logout', {
      method: 'POST',
      headers,
    });
    assert.equal(out, 204);
    const ended = await statusOf('/api/v1/tokens', { headers });
    assert.equal(ended, 401);
  });
});

/**
 * @param {Record<string, string>} headers - The upgrade's headers
 * @param {string[]} protocols - The subprotocols offered
 * @returns {Promise<string | number>} The one answered, or the refusal
 */
const dial = (headers, protocols) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `${d.url.replace('http', 'ws')}${LIVE_PATH}`,
      protocols,
      { headers }
    );
    ws.on('open', () => {
      resolve(ws.protocol);
      ws.close();
    });
    ws.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      response.resume();
      ws.terminate();
    });
    ws.on('error', reject);
  });

it('serves the script that hands the consent page its key', async () => {
  const script = await d.httpFetch('/ui/js/consent-key.mjs');
  assert.equal(script.status, 200);
  const text = await script.text();
  assert.match(text, /page_key/);
});

describe('the live socket', () => {
  it('takes the key as a subprotocol, which it never answers with', async () => {
    const { cookie, headers, key } = await enter('Barbara');
    const sent = { cookie, origin: headers.origin ?? '' };
    const answered = await dial(sent, [
      LIVE_PROTOCOL,
      `${LIVE_KEY_PROTOCOL}${key}`,
    ]);
    assert.equal(answered, LIVE_PROTOCOL);
    const without = await dial(sent, [LIVE_PROTOCOL]);
    assert.equal(without, 401);
    const wrong = await dial(sent, [
      LIVE_PROTOCOL,
      `${LIVE_KEY_PROTOCOL}wrong`,
    ]);
    assert.equal(wrong, 401);
  });
});

let asked = 0;

/**
 * @param {string[]} origins - `dashboard.origins`
 * @param {string} [host] - The name the browser asked for
 * @param {string} [origin] - The page's origin, where the browser names it
 * @returns {Promise<string>} The `Set-Cookie` a signed-in page gets
 */
const setCookie = async (origins, host = 'localhost:7700', origin) => {
  const { cookie, key } = await enter(`Radia ${++asked}`);
  await d.services.settings.update('dashboard', { origins });
  // A browser names no Origin on a read of its own page's origin; a proxy
  // hands on the name it was reached by, which `fetch` cannot set.
  const response = await d.daemon.server.app.inject({
    url: '/api/v1/auth/state',
    headers: {
      cookie,
      [PAGE_KEY_HEADER]: key,
      host,
      ...(origin && { origin }),
    },
  });
  await d.services.settings.update('dashboard', { origins: [] });

  return String(response.headers['set-cookie'] ?? '');
};

describe('the cookie behind an HTTPS proxy that listen.trustProxy does not name', () => {
  it('is Secure under any name but this machine own, and where all origins are HTTPS', async () => {
    const tailnet = ['https://hive.tail1234.ts.net'];
    const both = [...tailnet, 'http://localhost:7700'];
    for (const [origins, host, secure] of /** @type {const} */ ([
      [[], 'localhost:7700', false],
      [[], '127.0.0.1:7700', false],
      [[], 'hive.localhost:7700', false],
      [[], 'notlocalhost:7700', true],
      [both, 'localhost:7700', false],
      [both, 'hive.tail1234.ts.net', true],
      [tailnet, '127.0.0.1:7700', true],
    ])) {
      const set = await setCookie([...origins], host);
      assert.match(set, /^vsp_session=/);
      assert.equal(set.includes('; Secure'), secure, `${host} ${origins}`);
    }
  });

  it('is Secure for a page that names an HTTPS origin', async () => {
    const host = 'localhost:7700';
    const set = await setCookie([], host, `https://${host}`);
    assert.match(set, /; Secure/);
    const plain = await setCookie([], host, `http://${host}`);
    assert.doesNotMatch(plain, /; Secure/);
  });
});

describe('the key that only reads', () => {
  it('opens in an address what a browser loads by itself, and nothing else', async () => {
    const { cookie, view, key } = await enter('Mary');
    const controller = new AbortController();
    const stream = await d.httpFetch(`/api/v1/events?view=${view}`, {
      headers: { cookie },
      signal: controller.signal,
    });
    assert.equal(stream.status, 200);
    controller.abort();

    for (const [path, method] of [
      [`/api/v1/tokens?view=${view}`, 'GET'],
      [`/api/v1/events?view=${key}`, 'GET'],
      [`/api/v1/events?view=${view}&view=${view}`, 'GET'],
      [`/api/v1/tokens?view=${view}`, 'POST'],
    ]) {
      const status = await statusOf(path ?? '', {
        method,
        headers: { cookie },
      });
      assert.equal(status, 401, `${method} ${path}`);
    }
    const alone = await statusOf(`/api/v1/events?view=${view}`);
    assert.equal(alone, 401, 'the key without the cookie');
  });

  it('leaves the API reference, which holds nothing of this installation, to the cookie', async () => {
    const { cookie } = await enter('Joan');
    for (const path of ['/api/docs', '/api/docs/openapi.json']) {
      const status = await statusOf(path, { headers: { cookie } });
      assert.equal(status, 200, path);
    }
  });
});
