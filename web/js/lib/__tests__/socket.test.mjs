import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';

import {
  LIVE_CHECK_MS,
  LIVE_OPEN_TIMEOUT_MS,
  LIVE_REOPEN_SPREAD_MS,
  LIVE_RETRY_MS,
  LIVE_SILENCE_MS,
} from '../constants.mjs';
import { LiveSocket } from '../socket.mjs';

/** @import { LiveStream } from '../../types.d.ts' */

/** The daemon's side of the page's WebSocket. */
class FakeSocket extends EventTarget {
  /** @type {FakeSocket[]} */
  static all = [];

  /** Whether the browser refuses to open one at all. */
  static forbidden = false;

  readyState = 0;

  /** @type {any[]} */
  sent = [];

  /**
   * Keeps the socket, so a test can answer.
   *
   * @param {string} url - Where to
   */
  constructor(url) {
    super();
    if (FakeSocket.forbidden) {
      throw new DOMException('blocked', 'SecurityError');
    }
    this.url = url;
    FakeSocket.all.push(this);
  }

  /** @param {string} text - A frame of the page */
  send(text) {
    assert.equal(this.readyState, 1, 'sent before it opened');
    this.sent.push(JSON.parse(text));
  }

  /** The page closes it. */
  close() {
    this.readyState = 3;
  }

  /** The daemon lets the page in. */
  accept() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  /** @param {number} [code] - The close code, by default a lost connection */
  drop(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }

  /** @param {Record<string, unknown>} frame - A frame of the daemon */
  answer(frame) {
    const data = JSON.stringify(frame);
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

/** Stands in for the browser's EventSource. */
class FakeSource extends EventTarget {
  /** @type {FakeSource[]} */
  static all = [];

  readyState = 0;

  /** @param {string} url - The stream */
  constructor(url) {
    super();
    this.url = url;
    FakeSource.all.push(this);
  }

  /** Ends the stream. */
  close() {
    this.readyState = 2;
  }
}

const real = {
  WebSocket: globalThis.WebSocket,
  EventSource: globalThis.EventSource,
  window: globalThis.window,
  document: globalThis.document,
  location: globalThis.location,
};
Object.assign(globalThis, {
  WebSocket: FakeSocket,
  EventSource: FakeSource,
  location: { origin: 'https://hive.example' },
});
after(() => Object.assign(globalThis, real));

let page = new EventTarget();
let tab = Object.assign(new EventTarget(), { hidden: false });

const recheck = mock.fn();
/** @type {LiveSocket} */
let live;

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  recheck.mock.resetCalls();
  page = new EventTarget();
  tab = Object.assign(new EventTarget(), { hidden: false });
  Object.assign(globalThis, { window: page, document: tab });
  FakeSocket.all = [];
  FakeSource.all = [];
  live = new LiveSocket(recheck);
});
afterEach(() => mock.timers.reset());

/**
 * The socket opened last.
 *
 * @returns {FakeSocket} The socket
 */
const socket = () => /** @type {FakeSocket} */ (FakeSocket.all.at(-1));

/** The longest pause before the socket opens again. */
const PAUSE_MS = LIVE_RETRY_MS + LIVE_REOPEN_SPREAD_MS;

/**
 * Lets time pass in small steps, so a timer set by another one runs too.
 *
 * @param {number} ms - How long, a multiple of 1000
 */
const pass = ms => {
  for (let passed = 0; passed < ms; passed += 1000) {
    mock.timers.tick(1000);
  }
};

/**
 * Opens a stream and keeps what it tells the page.
 *
 * @param {string} path - The stream
 * @returns {{ stream: LiveStream, seen: any[] }} The stream, and each event as
 * its name, its data or the stream's state then
 */
const listen = path => {
  const stream = live.open(path);
  /** @type {any[]} */
  const seen = [];
  for (const type of ['open', 'error']) {
    stream.addEventListener(type, () => seen.push([type, stream.readyState]));
  }
  for (const type of ['message', 'job.queued', 'chunk', 'end']) {
    stream.addEventListener(type, event => {
      seen.push([type, JSON.parse(/** @type {MessageEvent} */ (event).data)]);
    });
  }

  return { stream, seen };
};

describe('the streams of a page', () => {
  it('share one socket, each with its own events', () => {
    const events = listen('/events');
    const log = listen('/jobs/j_1/log?follow=1');
    assert.equal(FakeSocket.all.length, 1);
    assert.equal(socket().url, 'wss://hive.example/api/v1/live');
    assert.equal(events.stream.readyState, 0);

    socket().accept();
    const console = listen('/orchestrators/main/pane/stream');
    assert.equal(FakeSocket.all.length, 1);
    assert.deepEqual(socket().sent, [
      { id: 1, get: '/events' },
      { id: 2, get: '/jobs/j_1/log?follow=1' },
      { id: 3, get: '/orchestrators/main/pane/stream' },
    ]);

    socket().answer({ id: 1, open: true });
    socket().answer({ id: 1, event: 'job.queued', eventId: '7', data: {} });
    socket().answer({ id: 2, open: true });
    socket().answer({ id: 2, event: 'chunk', data: { text: 'a\n', next: 0 } });
    socket().answer({});
    socket().answer({ id: 3, open: true });
    socket().answer({ id: 3, data: { keep: 0, lines: ['$'] } });
    assert.deepEqual(events.seen, [
      ['open', 1],
      ['job.queued', {}],
    ]);
    assert.deepEqual(log.seen, [
      ['open', 1],
      ['chunk', { text: 'a\n', next: 0 }],
    ]);
    assert.deepEqual(console.seen, [
      ['open', 1],
      ['message', { keep: 0, lines: ['$'] }],
    ]);
  });

  it('get a large frame once its last piece is there', () => {
    const events = listen('/events');
    const log = listen('/jobs/j_1/log?follow=1');
    socket().accept();
    socket().answer({ id: 2, open: true });
    /** @type {{ text: string, next?: number }} */
    let data = { text: '🐝 "quoted"\n', next: 0 };
    /**
     * Its two halves, cut in the middle of the bee.
     *
     * @returns {{ id: number; part: string; last: boolean; }[]} The two frames.
     */
    const halves = (/** @type {number} */ id) => {
      const whole = JSON.stringify({ id, event: 'chunk', data });
      const cut = whole.indexOf('🐝') + 1;

      return [
        { id, part: whole.slice(0, cut), last: false },
        { id, part: whole.slice(cut), last: true },
      ];
    };
    const [first = {}, second = {}] = halves(2);
    socket().answer(first);
    socket().answer({ id: 1, open: true });
    assert.deepEqual(events.seen, [['open', 1]]);
    assert.deepEqual(log.seen, [['open', 1]]);
    socket().answer(second);
    assert.deepEqual(log.seen.slice(1), [['chunk', data]]);

    data = { text: '🐝 and the next' };
    for (const half of halves(2)) {
      socket().answer(half);
    }
    assert.deepEqual(log.seen.slice(2), [['chunk', data]]);

    // The daemon ended the stream before the rest of one.
    socket().answer(first);
    socket().answer({ id: 2, end: true, retry: true });
    pass(LIVE_RETRY_MS);
    socket().answer({ id: 3, open: true });
    for (const half of halves(3)) {
      socket().answer(half);
    }
    assert.deepEqual(log.seen.slice(3), [
      ['error', 0],
      ['open', 1],
      ['chunk', data],
    ]);
  });

  it('end one by one, and the socket with the last', () => {
    const events = listen('/events');
    const log = listen('/jobs/j_1/log?follow=1');
    socket().accept();
    socket().answer({ id: 2, open: true });
    log.stream.addEventListener('end', () => log.stream.close());
    socket().answer({ id: 2, event: 'end', data: { state: 'failed' } });
    assert.equal(log.stream.readyState, 2);
    assert.deepEqual(socket().sent.at(-1), { id: 2, close: true });

    // What was still on its way.
    socket().answer({ id: 2, end: true, retry: true });
    assert.deepEqual(log.seen, [
      ['open', 1],
      ['end', { state: 'failed' }],
    ]);

    events.stream.close();
    assert.equal(socket().readyState, 3);
    pass(PAUSE_MS);
    assert.equal(FakeSocket.all.length, 1);

    listen('/events');
    assert.equal(FakeSocket.all.length, 2);
  });

  it('are asked for again after the daemon ended them, and not once refused', () => {
    const events = listen('/events');
    const console = listen('/orchestrators/main/pane/stream');
    const log = listen('/jobs/j_1/log?follow=1');
    socket().accept();
    socket().answer({ id: 1, open: true });
    socket().answer({ id: 1, event: 'job.queued', eventId: '7', data: {} });
    socket().answer({ id: 1, end: true, retry: true });
    socket().answer({ id: 2, end: true, status: 429, error: {} });
    socket().answer({ id: 3, open: true });
    socket().answer({ id: 3, end: true, retry: true });
    log.stream.close();
    assert.deepEqual(events.seen.at(-1), ['error', 0]);
    assert.deepEqual(console.seen, [['error', 2]]);

    mock.timers.tick(LIVE_RETRY_MS - 1);
    assert.equal(socket().sent.length, 3, 'not at once');
    mock.timers.tick(1);
    assert.deepEqual(socket().sent.slice(3), [
      { id: 4, get: '/events', last: '7' },
    ]);
    socket().answer({ id: 4, open: true });
    assert.deepEqual(events.seen.at(-1), ['open', 1]);

    socket().drop();
    pass(PAUSE_MS);
    socket().accept();
    assert.deepEqual(socket().sent, [{ id: 5, get: '/events', last: '7' }]);
  });

  it('start after the event the page names, or the one the daemon does', () => {
    const stream = live.open('/events', '7');
    socket().accept();
    assert.deepEqual(socket().sent, [{ id: 1, get: '/events', last: '7' }]);
    assert.equal(stream.last, '7');
    // Where a feed starts, which is no event.
    socket().answer({ id: 1, event: 'start', eventId: '9' });
    assert.equal(stream.last, '9');
  });
});

describe('a lost socket', () => {
  it('opens again and goes on after the last event', () => {
    const events = listen('/events');
    const log = listen('/jobs/j_1/log?follow=1');
    socket().accept();
    socket().answer({ id: 1, open: true });
    socket().answer({ id: 1, event: 'job.queued', eventId: '7', data: {} });
    socket().answer({ id: 1, event: 'message', data: {} });
    const lost = socket();
    lost.drop(1001);
    assert.deepEqual(events.seen.at(-1), ['error', 0]);
    assert.deepEqual(log.seen, [['error', 0]]);
    assert.equal(FakeSocket.all.length, 1);

    pass(PAUSE_MS);
    assert.equal(FakeSocket.all.length, 2);
    socket().accept();
    assert.deepEqual(socket().sent, [
      { id: 3, get: '/events', last: '7' },
      { id: 4, get: '/jobs/j_1/log?follow=1' },
    ]);
    lost.answer({ id: 3, event: 'job.queued', data: 'late' });
    socket().answer({ id: 3, open: true });
    assert.deepEqual(events.seen.at(-1), ['open', 1]);
    assert.equal(recheck.mock.callCount(), 0);
  });

  it('is told once to a stream the daemon ended before it stopped', () => {
    const events = listen('/events');
    const log = listen('/jobs/j_1/log?follow=1');
    socket().accept();
    socket().answer({ id: 1, open: true });
    socket().answer({ id: 1, end: true, retry: true });
    socket().drop(1001);
    assert.deepEqual(events.seen, [
      ['open', 1],
      ['error', 0],
    ]);
    assert.deepEqual(log.seen, [['error', 0]]);

    // Now an attempt to come back failed.
    pass(PAUSE_MS);
    socket().drop();
    assert.deepEqual(events.seen.slice(2), [['error', 0]]);
    assert.deepEqual(log.seen.slice(1), [['error', 0]]);
  });

  it('is tried for as long as it takes, and the session checked each time', () => {
    const { stream, seen } = listen('/events');
    socket().accept();
    socket().drop();

    for (const failures of [1, 2]) {
      pass(PAUSE_MS);
      assert.equal(FakeSocket.all.length, failures + 1);
      socket().drop();
      assert.equal(recheck.mock.callCount(), failures);
    }
    // One that gets no answer.
    pass(PAUSE_MS);
    pass(LIVE_OPEN_TIMEOUT_MS);
    assert.equal(socket().readyState, 3);
    assert.equal(recheck.mock.callCount(), 3);
    assert.equal(stream.readyState, 0);
    assert.equal(seen.length, 4);
    assert.equal(FakeSource.all.length, 0);

    // The check found that nobody is signed in.
    stream.close();
    pass(2 * PAUSE_MS);
    assert.equal(FakeSocket.all.length, 4);
  });

  it('does not come back at the same moment on every page', t => {
    t.mock.method(Math, 'random', () => 0.5);
    listen('/events');
    socket().accept();
    socket().drop();
    mock.timers.tick(LIVE_RETRY_MS + LIVE_REOPEN_SPREAD_MS / 2 - 1);
    assert.equal(FakeSocket.all.length, 1);
    mock.timers.tick(1);
    assert.equal(FakeSocket.all.length, 2);
  });

  it('leaves the session alone until the next one, or a sign-out would race', () => {
    listen('/events');
    socket().accept();
    socket().drop(4001);
    assert.equal(recheck.mock.callCount(), 0);
    pass(PAUSE_MS);
    socket().drop();
    assert.equal(recheck.mock.callCount(), 1);

    // It opens, but the person may be another one, or allowed less.
    pass(PAUSE_MS);
    socket().accept();
    assert.equal(recheck.mock.callCount(), 2);

    socket().drop(1001);
    pass(PAUSE_MS);
    socket().accept();
    assert.equal(recheck.mock.callCount(), 2, 'not after a restart');
  });

  it('is noticed when nothing comes any more', () => {
    const { seen } = listen('/events');
    socket().accept();
    for (let beats = 0; beats < 20; beats += 1) {
      pass(15_000);
      socket().answer({});
    }
    // A large log over a slow link holds up the heartbeat.
    pass(LIVE_SILENCE_MS);
    assert.deepEqual(seen, []);
    pass(LIVE_CHECK_MS);
    assert.deepEqual(seen, [['error', 0]]);
    pass(PAUSE_MS);
    assert.equal(FakeSocket.all.length, 2);
  });

  it('is noticed as soon as the reader is back', () => {
    const { seen } = listen('/events');
    socket().accept();
    tab.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(seen, []);

    // A computer that sleeps runs no timers.
    mock.timers.setTime(Date.now() + LIVE_SILENCE_MS + 1);
    tab.hidden = true;
    tab.dispatchEvent(new Event('visibilitychange'));
    tab.hidden = false;
    tab.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(seen, [['error', 0]]);
  });

  it('comes back with a page from the back/forward cache', () => {
    // The console leaves this to the socket, the other streams do it too.
    listen('/orchestrators/main/pane/stream');
    socket().accept();
    page.dispatchEvent(new Event('pagehide'));
    assert.equal(socket().readyState, 3);
    pass(PAUSE_MS);
    assert.equal(FakeSocket.all.length, 1);

    page.dispatchEvent(new Event('pageshow'));
    assert.equal(FakeSocket.all.length, 2);
    socket().accept();
    assert.deepEqual(socket().sent, [
      { id: 2, get: '/orchestrators/main/pane/stream' },
    ]);
  });
});

describe('a page whose first socket does not open', () => {
  /** Each way it is blocked. */
  const BLOCKED = {
    'the daemon or a proxy refuses it': () => socket().drop(),
    'nobody answers': () => pass(LIVE_OPEN_TIMEOUT_MS),
  };

  for (const [name, block] of Object.entries(BLOCKED)) {
    it(`uses event sources from then on when ${name}`, () => {
      const { stream, seen } = listen('/events');
      block();
      assert.deepEqual(
        FakeSource.all.map(({ url }) => url),
        ['/api/v1/events']
      );
      const [source] = FakeSource.all;
      assert.ok(source);
      source.readyState = 1;
      source.dispatchEvent(new Event('open'));
      source.dispatchEvent(new MessageEvent('job.queued', { data: '{}' }));
      assert.deepEqual(seen, [
        ['open', 1],
        ['job.queued', {}],
      ]);
      stream.close();
      assert.equal(source.readyState, 2);
      assert.equal(stream.readyState, 2);

      const log = live.open('/jobs/j_1/log?follow=1');
      assert.equal(log, FakeSource.all[1]);
      pass(2 * PAUSE_MS);
      assert.equal(FakeSocket.all.length, 1);
      assert.equal(recheck.mock.callCount(), 0);
    });
  }

  it('uses event sources when the browser forbids the socket', t => {
    FakeSocket.forbidden = true;
    t.after(() => {
      FakeSocket.forbidden = false;
    });
    const { seen } = listen('/events');
    FakeSource.all[0]?.dispatchEvent(new Event('open'));
    assert.deepEqual(seen, [['open', 0]]);
  });

  it('starts over when it was left before the answer', () => {
    listen('/events').stream.close();
    pass(LIVE_OPEN_TIMEOUT_MS);
    assert.equal(FakeSource.all.length, 0);

    listen('/events');
    assert.equal(FakeSocket.all.length, 2);
  });
});
