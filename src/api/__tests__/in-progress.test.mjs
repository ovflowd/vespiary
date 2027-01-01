import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createMcpModule } from '#src/mcp/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { MAX_IN_PROGRESS, MAX_OPEN_STREAMS } from '../constants.mjs';

/** @import { TestContext } from 'node:test' */
/**
 * @typedef {object} Fixture
 * @property {PromiseWithResolvers<unknown>} gate - Releases the queue pages
 * @property {() => number} held - How many queue pages were asked for
 * @property {string} one - The first caller's token
 * @property {string} two - The second's
 * @property {(token: string, signal?: AbortSignal) => Promise<Response>} read
 * - A queue read over REST
 * @property {(body: unknown, options?: { headers?: Record<string, string>,
 * signal?: AbortSignal }) => Promise<Response>} mcp - A POST of the first
 * @property {Awaited<ReturnType<typeof startTestDaemon>>} d - The daemon
 */

/**
 * A daemon whose queue pages wait until released, and two read-only callers.
 *
 * @param {TestContext} t - Test cleanup
 * @returns {Promise<Fixture>} The daemon's gate and how the callers read
 */
const fixture = async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  const gate = Promise.withResolvers();
  const { page } = d.services.queue;
  const held = t.mock.method(
    d.services.queue,
    'page',
    async (/** @type {Parameters<typeof page>[0]} */ query) => {
      await gate.promise;
      const result = await page(query);

      return result;
    }
  );
  t.after(async () => {
    gate.resolve(undefined);
    await d.stop();
  });
  const one = await d.services.tokens.create({
    label: 'one',
    role: 'observer',
  });
  const two = await d.services.tokens.create({
    label: 'two',
    role: 'observer',
  });
  /**
   * @param {string} token - Whose
   * @param {AbortSignal} [signal] - To give up
   * @returns {Promise<Response>} A queue read over REST
   */
  const read = (token, signal) =>
    d.httpFetch('/api/v1/queue', { token, signal });
  /**
   * @param {unknown} body - A message or a batch
   * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [options]
   * - More headers, and to give up
   * @returns {Promise<Response>} A POST of the first caller
   */
  const mcp = (body, { headers, signal } = {}) =>
    d.httpFetch('/mcp', {
      method: 'POST',
      token: one.token,
      signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });

  return {
    gate,
    held: () => held.mock.callCount(),
    one: one.token,
    two: two.token,
    read,
    mcp,
    d,
  };
};

/**
 * @param {number} id - The request's id
 * @returns {object} A `queue_list` call
 */
const queueList = id => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'queue_list', arguments: {} },
});

/**
 * @param {number} length - How many
 * @returns {object[]} A batch of calls
 */
const batch = length => Array.from({ length }, (_, i) => queueList(i + 1));

/**
 * @param {Promise<Response>} request - One that may be given up
 * @returns {Promise<void>} Once it ended either way
 */
const ended = async request => {
  try {
    await request;
  } catch {
    // Aborted.
  }
};

describe('requests in progress', () => {
  it('are capped per token, over REST and MCP together', async t => {
    const f = await fixture(t);
    const running = Array.from({ length: MAX_IN_PROGRESS - 1 }, () =>
      f.read(f.one)
    );
    running.push(f.mcp(queueList(1)));
    await waitUntil(() => f.held() === MAX_IN_PROGRESS);

    const refused = await f.read(f.one);
    assert.equal(refused.status, 429);
    assert.ok(refused.headers.get('retry-after'));
    const overMcp = await f.mcp(queueList(2));
    assert.equal(overMcp.status, 429);
    const notice = await f.mcp({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notice.status, 202);

    const other = f.read(f.two);
    await waitUntil(() => f.held() === MAX_IN_PROGRESS + 1);
    f.gate.resolve(undefined);

    for (const request of [...running, other]) {
      const response = await request;
      assert.equal(response.status, 200);
      await response.text();
    }
    const after = await f.read(f.one);
    assert.equal(after.status, 200);
  });

  for (const [kind, send] of /** @type {const} */ ([
    ['REST', 'read'],
    ['MCP', 'mcp'],
  ])) {
    it(`stay counted over ${kind} while the work of one given up goes on`, async t => {
      const f = await fixture(t);
      const abort = new AbortController();
      /**
       * @param {AbortSignal} [signal] - To give up
       * @returns {Promise<Response>} One queue read of the first caller
       */
      const one = signal =>
        send === 'read'
          ? f.read(f.one, signal)
          : f.mcp(queueList(1), { signal });
      const gone = Array.from({ length: MAX_IN_PROGRESS }, () =>
        ended(one(abort.signal))
      );
      await waitUntil(() => f.held() === MAX_IN_PROGRESS);
      abort.abort();
      await Promise.all(gone);
      // The daemon hears of the closed connections a moment later.
      await delay(100);

      const refused = await one();
      assert.equal(refused.status, 429);
      f.gate.resolve(undefined);
      await waitUntil(async () => {
        const response = await f.read(f.one);
        await response.text();

        return response.status === 200;
      });
    });
  }

  it('stop counting once a handler that returns nothing is done', async t => {
    const f = await fixture(t);
    const { secrets } = f.d.services;
    const removal = Promise.withResolvers();
    t.after(() => removal.resolve(undefined));
    t.mock.method(secrets, 'assertNotPersonal', async () => {});
    t.mock.method(secrets, 'get', async () => ({ id: 's_1', label: 'x' }));
    const removed = t.mock.method(secrets, 'remove', () => removal.promise);
    const admin = await f.d.services.tokens.create({
      label: 'admin',
      role: 'admin',
    });
    const abort = new AbortController();
    const gone = Array.from({ length: MAX_IN_PROGRESS }, () =>
      ended(
        f.d.httpFetch('/api/v1/secrets/s_1', {
          method: 'DELETE',
          token: admin.token,
          signal: abort.signal,
        })
      )
    );
    await waitUntil(() => removed.mock.callCount() === MAX_IN_PROGRESS);
    abort.abort();
    await Promise.all(gone);
    // The daemon hears of the closed connections a moment later.
    await delay(100);
    f.gate.resolve(undefined);

    const refused = await f.read(admin.token);
    assert.equal(refused.status, 429);
    removal.resolve(undefined);
    await waitUntil(async () => {
      const response = await f.read(admin.token);
      await response.text();

      return response.status === 200;
    });
  });

  it('leave event streams to a cap of their own, read or not', async t => {
    const f = await fixture(t);
    f.gate.resolve(undefined);
    /**
     * @param {string} token - Whose
     * @param {AbortSignal} signal - To hang up
     * @returns {Promise<Response>} An event stream, its body unread
     */
    const follow = (token, signal) =>
      f.d.httpFetch('/api/v1/events', { token, signal });
    const abort = new AbortController();
    const kept = new AbortController();
    // Node hangs up on an unread answer it collects as garbage.
    /** @type {Response[]} */
    const open = [];
    t.after(() => {
      abort.abort();
      kept.abort();
      open.length = 0;
    });

    for (let i = 0; i < MAX_OPEN_STREAMS; i++) {
      const stream = await follow(f.one, i ? kept.signal : abort.signal);
      assert.equal(stream.status, 200);
      open.push(stream);
    }
    const refused = await follow(f.one, kept.signal);
    assert.equal(refused.status, 429);
    assert.ok(refused.headers.get('retry-after'));
    const body = await refused.json();
    assert.equal(body.error.code, 'E_RATE_LIMITED');
    assert.ok(open.every(stream => !stream.bodyUsed));

    const other = await follow(f.two, kept.signal);
    assert.equal(other.status, 200);
    const read = await f.read(f.one);
    assert.equal(read.status, 200);

    abort.abort();
    await waitUntil(async () => {
      const again = await follow(f.one, kept.signal);

      return again.status === 200;
    });
  });

  it('are counted one by one in a batch, which newer clients may not send', async t => {
    const f = await fixture(t);
    f.gate.resolve(undefined);

    const many = await f.mcp(batch(MAX_IN_PROGRESS + 1));
    assert.equal(many.status, 400);
    const newer = await f.mcp(batch(2), {
      headers: { 'mcp-protocol-version': '2025-06-18' },
    });
    assert.equal(newer.status, 400);
    const body = await newer.json();
    assert.equal(body.error.code, -32600);
    assert.equal(f.held(), 0);

    const older = await f.mcp(batch(2), {
      headers: { 'mcp-protocol-version': '2025-03-26' },
    });
    assert.equal(older.status, 200);
    const answers = await older.json();
    assert.equal(answers.length, 2);
  });
});
