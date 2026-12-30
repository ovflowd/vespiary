import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';

import { api } from '../api.mjs';
import { LIVE_OPEN_TIMEOUT_MS, LIVE_RETRY_MS } from '../constants.mjs';
import {
  connection,
  connectLive,
  disconnectLive,
  onReopen,
  subscribe,
} from '../live.mjs';
import { refreshStatus, status, stopStatus, trackStatus } from '../status.mjs';

/** Stands in for the browser's EventSource. */
class FakeStream extends EventTarget {
  static CLOSED = 2;

  /** @type {FakeStream[]} */
  static all = [];

  readyState = 0;

  /**
   * Keeps the stream, so a test can drive it.
   *
   * @param {string} [last] - The event id it goes on after
   */
  constructor(last) {
    super();
    this.last = last;
    FakeStream.all.push(this);
  }

  /** The connection is up, for the first time or again. */
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  /**
   * The connection is lost.
   *
   * @param {boolean} gaveUp - Whether the browser stops trying
   */
  drop(gaveUp) {
    this.readyState = gaveUp ? FakeStream.CLOSED : 0;
    this.dispatchEvent(new Event('error'));
  }

  /**
   * Delivers one event, by default of a job.
   *
   * @param {string} [type] - Its type
   * @param {Record<string, unknown>} [data] - Its payload
   */
  send(type = 'job.queued', data = {}) {
    const message = JSON.stringify({ type, data });
    this.dispatchEvent(new MessageEvent(type, { data: message }));
  }

  /** Ends the stream. */
  close() {
    this.readyState = FakeStream.CLOSED;
  }
}

const { EventSource: realSource, window: realWindow } = globalThis;
const page = new EventTarget();
Object.assign(globalThis, { EventSource: FakeStream, window: page });
after(() =>
  Object.assign(globalThis, { EventSource: realSource, window: realWindow })
);

/**
 * The stream opened last.
 *
 * @returns {FakeStream} The stream
 */
const latest = () => /** @type {FakeStream} */ (FakeStream.all.at(-1));

/**
 * Lets time pass in small steps, so a timer set by another one runs too.
 *
 * @param {number} ms - How long, a multiple of 50
 */
const pass = ms => {
  for (let passed = 0; passed < ms; passed += 50) {
    mock.timers.tick(50);
  }
};

/** Leaves the page and comes back to it from the back/forward cache. */
const leaveAndReturn = () => {
  page.dispatchEvent(new Event('pagehide'));
  page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
};

/** Each way a stream that was open comes back. */
const REOPENINGS = {
  'the browser reconnects by itself': () => {
    latest().drop(false);
    latest().open();
  },
  'the browser gave up on the stream': () => {
    const lost = latest();
    lost.drop(true);
    mock.timers.tick(LIVE_RETRY_MS);
    assert.notEqual(latest(), lost);
    latest().open();
  },
  'the page returns from the back/forward cache': () => {
    const left = latest();
    leaveAndReturn();
    assert.notEqual(latest(), left);
    latest().open();
  },
  'the page returns after leaving in the pause before a retry': () => {
    const lost = latest();
    lost.drop(true);
    leaveAndReturn();
    assert.notEqual(latest(), lost);
    latest().open();
  },
};

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  mock.method(
    api,
    'stream',
    (/** @type {string} */ _path, /** @type {string} */ last) =>
      new FakeStream(last)
  );
});
afterEach(() => {
  stopStatus();
  disconnectLive();
  mock.restoreAll();
  mock.timers.reset();
});

describe('onReopen', () => {
  for (const [name, reopen] of Object.entries(REOPENINGS)) {
    it(`calls its listeners once when ${name}`, () => {
      const listener = mock.fn();
      const stop = onReopen(listener);
      connectLive();
      latest().open();
      assert.equal(listener.mock.callCount(), 0, 'not on the first opening');

      reopen();
      assert.equal(listener.mock.callCount(), 1);

      stop();
      reopen();
      assert.equal(listener.mock.callCount(), 1, 'not once unsubscribed');
    });
  }

  it('starts over after a sign-out', t => {
    const listener = mock.fn();
    t.after(onReopen(listener));
    connectLive();
    latest().open();
    disconnectLive();

    connectLive();
    latest().open();
    assert.equal(listener.mock.callCount(), 0);
  });

  it('counts a late first opening: the page loaded without it', t => {
    const listener = mock.fn();
    t.after(onReopen(listener));
    connectLive();
    pass(LIVE_OPEN_TIMEOUT_MS);
    latest().open();
    assert.equal(listener.mock.callCount(), 1);
  });
});

describe('connectLive', () => {
  it('goes on after the last event, also with a new stream', () => {
    connectLive();
    assert.equal(latest().last, undefined);
    latest().open();
    latest().last = '7';

    for (const reopen of Object.values(REOPENINGS)) {
      reopen();
      assert.equal(latest().last, '7');
    }

    disconnectLive();
    connectLive();
    assert.equal(latest().last, undefined, 'the next person starts afresh');
  });

  it('stays closed when the page returns to who may not have it', () => {
    connectLive();
    latest().drop(true);
    disconnectLive();
    // As the dashboard says for somebody in no group.
    connection.value = 'offline';
    const opened = FakeStream.all.length;
    leaveAndReturn();
    pass(LIVE_RETRY_MS);
    assert.equal(FakeStream.all.length, opened);
  });

  it('says that it is offline once a lost stream did not come back', () => {
    connectLive();
    latest().drop(false);
    latest().drop(false);
    assert.equal(connection.value, 'connecting', 'it was never there');
    latest().open();
    assert.equal(connection.value, 'open');

    latest().drop(false);
    assert.equal(connection.value, 'connecting');
    latest().drop(false);
    assert.equal(connection.value, 'offline');
    latest().drop(false);
    assert.equal(connection.value, 'offline');
    latest().open();
    assert.equal(connection.value, 'open');
  });
});

describe('subscribe', () => {
  it('offers a change signal under the name of its area', t => {
    const account = mock.fn();
    const others = mock.fn();
    t.after(subscribe('changed.account', account));
    t.after(subscribe(['changed.person', 'job.*'], others));
    connectLive();
    latest().open();

    latest().send('data.changed', { area: 'account' });
    assert.equal(account.mock.callCount(), 1);
    assert.equal(others.mock.callCount(), 0);
  });
});

/**
 * Connects and starts keeping the status fresh, as signing in does.
 *
 * @returns {() => number} How often the status was loaded since
 */
const signIn = () => {
  const get = mock.method(api, 'get', async () => ({}));
  connectLive();
  trackStatus();
  latest().open();
  pass(5000);
  assert.equal(get.mock.callCount(), 1, 'the first opening loads nothing');

  return () => get.mock.callCount() - 1;
};

describe('trackStatus', () => {
  it('refreshes for account changes within a second', () => {
    const loads = signIn();
    latest().send('data.changed', { area: 'account' });
    pass(1000);
    assert.equal(loads(), 1);
  });

  it('loads after the quiet time that follows one event', () => {
    const loads = signIn();
    latest().send();
    mock.timers.tick(399);
    assert.equal(loads(), 0);
    mock.timers.tick(1);
    assert.equal(loads(), 1);
  });

  it('loads every 2 s while events keep coming', () => {
    const loads = signIn();
    for (let passed = 100; passed <= 10_000; passed += 100) {
      latest().send();
      mock.timers.tick(100);
      assert.equal(loads(), Math.floor(passed / 2000));
    }
  });

  for (const [name, reopen] of Object.entries(REOPENINGS)) {
    it(`loads once when ${name}`, () => {
      const loads = signIn();
      mock.method(Math, 'random', () => 0.9);
      reopen();
      pass(1250);
      assert.equal(loads(), 0, 'spread over up to 1 s');
      pass(5000);
      assert.equal(loads(), 1);
    });
  }

  for (const random of [0, 0.2, 0.9]) {
    it(`loads once for a reopening and the events it replays (${random})`, () => {
      const loads = signIn();
      mock.method(Math, 'random', () => random);
      REOPENINGS['the browser reconnects by itself']();
      latest().send();
      latest().send();
      pass(5000);
      assert.equal(loads(), 1);
    });
  }

  it('never replaces a newer reply with an older one', async () => {
    /** @type {((value: unknown) => void)[]} */
    const answers = [];
    mock.method(
      api,
      'get',
      () => new Promise(resolve => answers.push(resolve))
    );
    const loads = [refreshStatus(), refreshStatus(), refreshStatus()];

    for (const [load, shown] of [
      [1, 1],
      [0, 1],
      [2, 2],
    ]) {
      answers[load]?.({ load });
      await loads[load];
      assert.deepEqual(status.value, { load: shown });
    }
  });

  it('drops a reply that comes after the sign-out', async () => {
    /** @type {PromiseWithResolvers<unknown>} */
    const answer = Promise.withResolvers();
    mock.method(api, 'get', () => answer.promise);
    const load = refreshStatus();
    stopStatus();
    answer.resolve({ load: 1 });
    await load;
    assert.equal(status.value, null);
  });

  it('drops what is waiting on sign-out and starts fresh', () => {
    signIn();
    REOPENINGS['the browser reconnects by itself']();
    latest().send();
    stopStatus();
    disconnectLive();

    const loads = signIn();
    pass(5000);
    assert.equal(loads(), 0);
  });
});
