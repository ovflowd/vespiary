import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import { authOfSession } from '#api/auth/rights.mjs';
import { EVENT_SCOPE_RECHECK_MS } from '#api/constants.mjs';
import { openSse } from '#api/sse.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { streamPane } from '../pane-stream.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Person } from '#services/types.d.ts' */
/** @import { TestContext } from 'node:test' */
/** @import {FastifyRequest, FastifyReply} from 'fastify' */
/** @import {RouteContext} from '#api/types.d.ts' */

/**
 * Simulate Node accepting the last write before it signals backpressure.
 *
 * @returns {{request: FastifyRequest, reply: FastifyReply, raw: EventEmitter &
 * {destroyed: boolean}, response: EventEmitter & {writableLength: number,
 * writableNeedDrain: boolean, destroyed: boolean, writableEnded: boolean,
 * writeHead: () => void, write: (frame: string) => boolean, end: () => void,
 * destroy: () => void}, writes: string[]}}
 */
const client = (tokenId = 'admin') => {
  const raw = Object.assign(new EventEmitter(), { destroyed: false });
  /** @type {string[]} */
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    writableLength: 0,
    writableNeedDrain: false,
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    /**
     * @param {string} frame - Wire output
     * @returns {boolean}
     */
    write(frame) {
      writes.push(frame);
      return !this.writableNeedDrain;
    },
    end() {
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    },
  });
  const request = /** @type {FastifyRequest} */ (
    /** @type {unknown} */ ({
      raw,
      auth: { role: 'admin', via: 'token', tokenId },
    })
  );
  const reply = /** @type {FastifyReply} */ (
    /** @type {unknown} */ ({ raw: response, hijack() {} })
  );
  return { request, reply, raw, response, writes };
};

it('removes early disconnects, transport errors and oversized writes', () => {
  const streams = new Set();
  for (const reason of ['early', 'error', 'size', 'ended']) {
    const { request, reply, raw, response, writes } = client();
    raw.destroyed = reason === 'early';
    response.writableEnded = reason === 'ended';
    const stream = openSse(request, reply, { streams, maxBytes: 64 });
    if (reason === 'error') {
      raw.emit('error', new Error('lost'));
    } else if (reason === 'size') {
      stream.send({ data: 'x'.repeat(65) });
    } else {
      assert.equal(writes.length, 0);
    }
    assert.ok(stream.closed());
    assert.equal(streams.size, 0);
  }
});

it('pauses heartbeats until drain and destroys a stalled socket after 30 seconds', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { request, reply, response, writes } = client();
  const streams = new Set();
  const stream = openSse(request, reply, { streams });
  response.writableNeedDrain = true;
  stream.comment('blocked');
  t.mock.timers.tick(15000);
  assert.equal(writes.length, 1);
  response.writableNeedDrain = false;
  response.emit('drain');
  t.mock.timers.tick(15000);
  assert.equal(writes.length, 2);
  response.writableNeedDrain = true;
  stream.comment('blocked');
  t.mock.timers.tick(29999);
  assert.equal(writes.length, 2);
  assert.ok(!stream.closed());
  t.mock.timers.tick(1);
  assert.ok(response.destroyed);
  assert.equal(streams.size, 0);
});

it('shares a capture, limits admission and revokes before an in-flight frame resolves', async t => {
  await using fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { id } = await fixture.services.tokens.create({
    label: 'reader',
    role: 'admin',
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  let captures = 0;
  /**
   * Hold a changed frame until access ends.
   *
   * @returns {Promise<{ text: string; mode: string; }>}
   */
  const capture = async () => {
    captures++;
    let text = 'before';
    if (captures > 2) {
      text = await pending.promise;
    }
    return { text, mode: 'tmux' };
  };
  /**
   * @param {ReturnType<typeof client>} c - One connection
   * @returns {Promise<void>}
   */
  const join = c =>
    streamPane(c.request, c.reply, ctx, { id: 'main', capture });
  const first = client(id);
  const second = client(id);
  await join(first);
  await join(second);
  await join(client(id));
  await assert.rejects(join(client(id)), { code: 'E_RATE_LIMITED' });
  await fixture.services.settings.update('dashboard', { paneStreamsTotal: 3 });
  await assert.rejects(join(client('other')), { code: 'E_RATE_LIMITED' });
  assert.equal(captures, 1);
  t.mock.timers.tick(800);
  await flush();
  assert.equal(captures, 2);
  assert.deepEqual(first.writes, second.writes);
  assert.match(second.writes.join(''), /before/);
  first.raw.emit('close');
  t.mock.timers.tick(800);
  assert.equal(captures, 2);
  t.mock.timers.tick(800);
  assert.equal(captures, 3);
  fixture.clock.advance(800);
  await fixture.services.tokens.revoke(id);
  pending.resolve('after');
  await flush();
  assert.equal(ctx.streams.size, 0);
  assert.doesNotMatch(second.writes.join(''), /after/);
  t.mock.timers.tick(5000);
  assert.equal(captures, 3);
});

it("shows a person's token nothing unless it may do everything an owner can", async () => {
  await using fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { people, tokens } = fixture.services;
  const owner = await people.create({ name: 'Olga', roles: ['owner'] });

  for (const [permission, captured] of /** @type {const} */ ([
    ['queue', 0],
    ['owner', 1],
  ])) {
    const { id } = await tokens.createFor({
      personId: owner.id,
      label: permission,
      permissions: [permission],
    });
    let captures = 0;
    // Let in as an owner, by what was read before it opened.
    const c = client(id);
    await streamPane(c.request, c.reply, ctx, {
      id: permission,
      capture: async () => {
        captures++;
        return { text: 'Working', mode: 'tmux' };
      },
    });
    assert.equal(captures, captured, permission);
    c.raw.emit('close');
  }
});

it('waits longer after masking took long, so it cannot keep the daemon busy', async t => {
  await using fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { id } = await fixture.services.tokens.create({
    label: 'reader',
    role: 'admin',
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  // More of a long secret changes the text, but not what masking leaves of it.
  const frames = [
    { took: 300, text: '[redacted]', wait: 3000 },
    { took: 600, text: '[redacted]', wait: 6000 },
    { took: 10, text: 'Done', wait: 800 },
    { took: 10, text: 'Done', wait: 1600 },
    { took: 300, text: 'prompt', mode: 'tmux', wait: 800 },
  ];
  let captures = 0;
  const c = client(id);
  await streamPane(c.request, c.reply, ctx, {
    id: 'main',
    capture: async () => {
      const {
        took,
        text,
        mode = 'headless',
      } = frames[captures++] ?? { took: 0, text: '' };
      now += took;
      return { text, mode };
    },
  });
  await flush();
  for (const [index, { wait }] of frames.entries()) {
    t.mock.timers.tick(wait - 1);
    await flush();
    assert.equal(captures, index + 1, `waits ${wait} ms`);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(captures, index + 2);
  }
  c.raw.emit('close');
});

/**
 * Opens the stream of an owner signed in with the passkey `cred`.
 *
 * @param {TestContext} t
 * @returns {Promise<{fixture: TestServices, ctx: RouteContext, person: Person,
 * response: ReturnType<typeof client>["response"]}>}
 */
const openAsOwner = async t => {
  const fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { people, webSessions } = fixture.services;
  await people.create({ name: 'other', roles: ['owner'] });
  const person = await people.create({ name: 'reader', roles: ['owner'] });
  await webSessions.addCredential({
    id: 'cred',
    userLabel: 'browser',
    personId: person.id,
    publicKey: new Uint8Array([1]),
  });
  const { sessionId } = await webSessions.create({
    credentialId: 'cred',
    ttlMs: 60000,
  });
  const session = await webSessions.verify(sessionId, { ttlMs: 60000 });
  assert.ok(session);
  const c = client();
  t.after(() => c.raw.emit('close'));
  c.request.auth = authOfSession(session);
  await streamPane(c.request, c.reply, ctx, {
    id: 'main',
    capture: async () => ({ text: 'start', mode: 'tmux' }),
  });
  assert.equal(ctx.streams.size, 1);
  return { fixture, ctx, person, response: c.response };
};

it('ends an owner stream immediately on demotion while idle', async t => {
  const { fixture, ctx, person, response } = await openAsOwner(t);
  await using _ = fixture;
  await fixture.services.people.update(person.id, { roles: ['member'] });
  assert.equal(ctx.streams.size, 0);
  assert.ok(response.writableEnded);
});

it('ends an owner stream after its passkey moves to a member', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { fixture, ctx, response } = await openAsOwner(t);
  await using _ = fixture;
  const { people, webSessions } = fixture.services;
  const member = await people.create({ name: 'member', roles: ['member'] });
  await webSessions.updateCredential('cred', { personId: member.id });
  t.mock.timers.tick(EVENT_SCOPE_RECHECK_MS);
  t.mock.timers.reset();
  await waitUntil(() => ctx.streams.size === 0, { what: 'the stream closed' });
  assert.ok(response.writableEnded);
});

it('debounces viewer changes and restores only after the last disconnect', async t => {
  await using fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { id } = await fixture.services.tokens.create({
    label: 'reader',
    role: 'admin',
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {(number|undefined)[]} */
  const widths = [];
  /**
   * @param {number} columns - Requested width
   * @returns {Promise<ReturnType<typeof client>>}
   */
  const join = async columns => {
    const c = client(id);
    await streamPane(c.request, c.reply, ctx, {
      id: 'main',
      size: { columns, rows: 30 },
      resize: async size => {
        widths.push(size?.columns);
        return true;
      },
      capture: async () => ({ text: 'ready', mode: 'tmux' }),
    });
    return c;
  };
  const first = await join(120);
  first.raw.emit('close');
  const next = await join(140);
  t.mock.timers.tick(150);
  await flush();
  assert.match(next.writes.join(''), /"attached":true/);
  const second = await join(150);
  next.raw.emit('close');
  t.mock.timers.tick(400);
  assert.deepEqual(widths, [140]);
  second.raw.emit('close');
  t.mock.timers.tick(350);
  await flush();
  assert.deepEqual(widths, [140, undefined]);
});

it("closes a console once somebody else's private chat arrives", async t => {
  await using fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { id } = await fixture.services.tokens.create({
    label: 'reader',
    role: 'admin',
  });
  const reader = client(id);
  await streamPane(reader.request, reader.reply, ctx, {
    id: 'main',
    capture: async () => ({ text: 'screen', mode: 'tmux' }),
  });
  t.after(() => reader.raw.emit('close'));
  assert.ok(!reader.response.writableEnded);

  await fixture.services.requests.post({
    text: 'between us',
    source: 'chat',
    chatKind: 'dm',
    personId: 'pe_1',
    fromLabel: 'Alice',
  });
  await waitUntil(() => reader.response.writableEnded);
});

it('opens no console for a private chat that came in while it was let in', async t => {
  await using fixture = await createTestServices();
  const ctx = /** @type {RouteContext} */ (
    /** @type {unknown} */ ({ ...fixture, streams: new Set() })
  );
  const { id } = await fixture.services.tokens.create({
    label: 'reader',
    role: 'admin',
  });
  // After the route's own check, before the stream listens.
  await fixture.services.requests.post({
    text: 'between us',
    source: 'chat',
    chatKind: 'dm',
    personId: 'pe_1',
    fromLabel: 'Alice',
  });
  const reader = client(id);
  let captures = 0;
  await streamPane(reader.request, reader.reply, ctx, {
    id: 'main',
    capture: async () => {
      captures++;
      return { text: 'screen', mode: 'tmux' };
    },
  });
  t.after(() => reader.raw.emit('close'));
  assert.ok(reader.response.writableEnded);
  assert.equal(captures, 0);
});
