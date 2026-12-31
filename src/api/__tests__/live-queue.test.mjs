import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  LIVE_BEHIND_MS,
  LIVE_PIECE_CHARS,
  LIVE_QUEUE_BYTES,
  LIVE_WINDOW_BYTES,
} from '../constants.mjs';
import { answered, drop, outputOf } from '../live-queue.mjs';

/** @import { LiveChannel, LiveConnection } from '../types.d.ts' */
/** @import { StreamOutput } from '../types.d.ts' */

/**
 * A connection whose page takes nothing until `drain`.
 *
 * @param {number} [window] - What may be under way at first
 * @returns {{ conn: LiveConnection, frames: any[], pings: { id: string, end: number }[], drain: () => void, open: (id: number) => { channel: LiveChannel, output: any, ended: () => boolean } }}
 * The connection, what it was sent, the pings among that with the bytes up to
 * each, and how to open a stream on it
 */
const slowPage = (window = 0) => {
  /** @type {any[]} */
  const frames = [];
  /** @type {{ id: string, end: number }[]} */
  const pings = [];
  const ws = {
    /**
     * @param {string} text - The frame
     * @returns {number} The number of frames so far.
     */
    send: text => frames.push(JSON.parse(text)),
    /**
     * @param {string} id - What the page answers
     * @returns {number} The number of pings so far.
     */
    ping: id => pings.push({ id, end: conn.sent }),
  };
  const conn = /** @type {LiveConnection} */ (
    /** @type {unknown} */ ({
      ws,
      channels: new Map(),
      waiting: 0,
      sent: 0,
      read: 0,
      window,
      pings: [],
      missed: 0,
      open: true,
    })
  );

  /**
   * Opens a stream as a route does.
   *
   * @returns {{ channel: LiveChannel; output: StreamOutput; ended: () => boolean; }} The channel, its output and whether it ended.
   */
  const open = (/** @type {number} */ id) => {
    /** @type {LiveChannel} */
    const channel = { id, queue: [], waiting: 0, opened: false, done: false };
    let done = false;
    const output = outputOf(
      conn,
      channel
    )({
      close: () => {
        done = true;
      },
      ended: () => done,
    });
    conn.channels.set(id, channel);
    output.start();

    return { channel, output, ended: () => done };
  };

  return {
    conn,
    frames,
    pings,
    open,
    /** The page takes all that waits. */
    drain() {
      conn.window = 1;
      open(99);

      for (const { id } of pings) {
        answered(conn, id);
      }
    },
  };
};

const NEARLY_HALF = 'x'.repeat(LIVE_QUEUE_BYTES / 2 - 1024);

it('ends the stream with the most waiting, whichever sends', () => {
  const page = slowPage();
  const feed = page.open(1);
  const small = page.open(2);
  const large = page.open(3);
  small.output.send({ data: NEARLY_HALF.slice(1024) });
  large.output.send({ data: NEARLY_HALF });
  assert.ok(!large.ended(), 'it all still fits');

  feed.output.send({ event: 'alert', data: 'y'.repeat(4 * 1024) });
  assert.ok(large.ended());
  assert.ok(!small.ended());
  assert.ok(!feed.ended());

  page.drain();
  assert.deepEqual(
    page.frames.filter(frame => frame.id === 3),
    [{ id: 3, end: true, retry: true }]
  );
  assert.ok(page.frames.some(frame => frame.event === 'alert'));
});

it('is ready for more while less waits than a turn takes', () => {
  const page = slowPage();
  const { output } = page.open(1);
  assert.equal(output.send({ data: 'an event' }), true);
  assert.equal(output.send({ data: 'x'.repeat(LIVE_PIECE_CHARS) }), false);
  assert.equal(output.ready(), false);
  page.drain();
  assert.equal(output.ready(), true);
});

it('sends as much of many small frames as of a large one', () => {
  const page = slowPage(LIVE_WINDOW_BYTES.min);
  const { conn, frames, pings } = page;
  page.open(1).output.send({ data: 'x'.repeat(LIVE_QUEUE_BYTES / 2) });
  const { channel, output } = page.open(2);
  let left = 300;
  let bytes = 0;

  while (left > 0 || channel.queue.length > 0) {
    // As a replay does.
    while (left > 0 && output.ready()) {
      const event = { event: 'alert', data: `${left} ${'y'.repeat(200)}` };
      output.send(event);
      bytes += JSON.stringify({ id: 2, ...event }).length;
      left -= 1;
    }

    answered(conn, String(pings.shift()?.id));
  }

  const pieces = frames.filter(frame => 'part' in frame).length;
  // What was under way before the first one, and a turn for each of theirs.
  const most = (LIVE_WINDOW_BYTES.max + bytes) / LIVE_PIECE_CHARS + 1;
  assert.ok(pieces <= most, `${pieces} pieces went before the last event`);
});

it('forgets a stream the page stopped, with what waits of it', () => {
  const page = slowPage();

  for (let id = 1; id <= 4; id++) {
    const { channel, output, ended } = page.open(id);
    output.send({ data: NEARLY_HALF });
    assert.ok(!ended());
    drop(page.conn, channel);
    assert.ok(ended());
  }

  assert.equal(page.conn.waiting, 0);
  page.drain();
  assert.deepEqual(
    page.frames.map(frame => frame.id),
    [99]
  );
});

it('sends a large frame in pieces, with the others between them', () => {
  const page = slowPage();
  const { output } = page.open(1);
  // Cut in the middle of a character, and quoted twice.
  const data = '🐝"'.repeat(LIVE_PIECE_CHARS);
  output.send({ event: 'chunk', data });
  page.open(2).output.send({ data: 'an event' });
  page.drain();
  const pieces = page.frames.filter(frame => 'part' in frame);
  assert.ok(pieces.every(({ id }) => id === 1));
  assert.ok(pieces.every(({ part }) => part.length <= LIVE_PIECE_CHARS));
  assert.deepEqual(
    pieces.map(({ last }) => last),
    pieces.map((_, index) => index === pieces.length - 1)
  );
  assert.deepEqual(JSON.parse(pieces.map(({ part }) => part).join('')), {
    id: 1,
    event: 'chunk',
    data,
  });
  const event = page.frames.findIndex(frame => frame.data === 'an event');
  assert.ok(event < page.frames.indexOf(pieces[2]), 'it waited for the rest');
});

for (const [line, rate, delay] of /** @type {const} */ ([
  ['a slow line', 24, 50],
  ['a faster one', 96, 50],
  ['a fast one to far away', 10_000, 300],
])) {
  it(`keeps under way what ${line} carries in about a second`, t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { conn, pings, open } = slowPage(LIVE_WINDOW_BYTES.min);
    open(1).output.send({ data: 'x'.repeat(LIVE_QUEUE_BYTES / 2) });
    /** @type {{ id: string, at: number }[]} */
    const answers = [];
    let carried = 0;
    let free = 0;
    let most = 0;

    while (conn.read < conn.sent) {
      for (const { id, end } of pings.splice(0)) {
        // Bytes per millisecond, one after the other.
        free = Math.max(free, now) + (end - carried) / rate;
        carried = end;
        answers.push({ id, at: free + delay });
      }

      const answer = answers.shift();
      assert.ok(answer);
      now = answer.at;
      answered(conn, answer.id);
      most = Math.max(most, conn.sent - conn.read);
    }

    assert.equal(conn.waiting, 0, 'something never arrived');
    const second = rate * LIVE_BEHIND_MS;
    const limit = Math.min(second, LIVE_WINDOW_BYTES.max);
    assert.ok(most <= limit + LIVE_PIECE_CHARS, `${most} bytes`);
    assert.ok(
      most >= Math.min(second / 2, LIVE_WINDOW_BYTES.max),
      `only ${most} bytes`
    );
  });
}

it('takes the answer to the last ping for those before it', () => {
  const page = slowPage(LIVE_WINDOW_BYTES.min);
  const { output } = page.open(1);
  output.send({ data: 'x'.repeat(LIVE_WINDOW_BYTES.min * 4) });
  const { conn, pings } = page;
  const [first, ...others] = pings;
  assert.ok(first && others.length > 1);
  answered(conn, 'never sent');
  assert.equal(conn.read, 0);

  while (conn.read < conn.sent) {
    answered(conn, String(pings.at(-1)?.id));
  }

  assert.equal(conn.waiting, 0);
  assert.deepEqual(conn.pings, []);
  answered(conn, first.id);
  assert.equal(conn.read, conn.sent);
});
