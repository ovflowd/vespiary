import { randomUUID } from 'node:crypto';

import {
  LIVE_BEHIND_MS,
  LIVE_PIECE_CHARS,
  LIVE_QUEUE_BYTES,
  LIVE_WINDOW_BYTES,
} from './constants.mjs';

/**
 * @import {
 *   LiveCall,
 *   LiveChannel,
 *   LiveConnection,
 *   SseEvent,
 *   StreamOutput,
 * } from './types.d.ts'
 */

/**
 * Asks the page to say once it read everything up to here. Only one that did
 * can repeat the id.
 *
 * @param {LiveConnection} conn - The connection
 * @returns {void}
 */
export const ping = conn => {
  const id = randomUUID();

  conn.pings.push({
    id,
    sent: conn.sent,
    ahead: conn.sent - conn.read,
    at: performance.now(),
  });
  conn.ws.ping(id);
};

/**
 * Sends the next that waits of a stream.
 *
 * @param {LiveConnection} conn - The connection
 * @param {LiveChannel} channel - The stream
 * @returns {number} Its bytes, 0 when nothing waits
 */
const sendNext = (conn, channel) => {
  const piece = channel.queue.shift();

  if (!piece) {
    return 0;
  }

  const { text, bytes, last } = piece;

  channel.waiting -= bytes;
  conn.waiting -= bytes;
  conn.sent += bytes;
  conn.ws.send(
    last === undefined
      ? text
      : JSON.stringify({ id: channel.id, part: text, last })
  );

  return bytes;
};

/**
 * Hands a connection what waits, each stream in turn, while no more is under
 * way than its line carries in about `LIVE_BEHIND_MS`. The answered pings tell,
 * as nothing here can: the system and a proxy take megabytes ahead of a slow
 * line, and an event would wait behind them for minutes. A turn is a piece of
 * a large frame or as much in small ones: else many events would each wait for
 * a piece of the console.
 *
 * @param {LiveConnection} conn - The connection
 * @returns {void}
 */
const pump = conn => {
  while (conn.open && conn.sent - conn.read < conn.window) {
    const channel = conn.channels
      .values()
      .find(({ queue }) => queue.length > 0);

    if (!channel) {
      return;
    }

    let turn = 0;

    while (turn < LIVE_PIECE_CHARS && channel.queue.length > 0) {
      turn += sendNext(conn, channel);
    }

    ping(conn);
    conn.channels.delete(channel.id);

    if (!channel.done || channel.queue.length > 0) {
      conn.channels.set(channel.id, channel);
    }
  }
};

/**
 * Notes how far a page has read, and sends as much more as it can take.
 *
 * @param {LiveConnection} conn - The connection
 * @param {string} id - The ping it answers, which may be the last of several
 * @returns {void}
 */
export const answered = (conn, id) => {
  const index = conn.pings.findIndex(sent => sent.id === id);
  const [last] = conn.pings.splice(0, index + 1).slice(-1);

  if (!last) {
    return;
  }

  const took = Math.max(1, performance.now() - last.at);
  const { min, max } = LIVE_WINDOW_BYTES;

  conn.missed = 0;
  conn.read = last.sent;
  conn.window = Math.min(
    max,
    Math.max(min, (last.ahead / took) * LIVE_BEHIND_MS)
  );
  pump(conn);
};

/**
 * Forgets what waits of a stream.
 *
 * @param {LiveConnection} conn - The connection
 * @param {LiveChannel} channel - The stream
 * @returns {void}
 */
const discard = (conn, channel) => {
  conn.waiting -= channel.waiting;
  channel.waiting = 0;
  channel.queue = [];
};

/**
 * Queues a frame of a stream, a large one in pieces. When too much waits on
 * the connection, the stream with the most is ended and its backlog dropped:
 * the page asks for it again, and the others go on.
 *
 * @param {LiveConnection} conn - The connection
 * @param {LiveChannel} channel - The stream
 * @param {Record<string, unknown>} content - The frame, without its id
 * @returns {void}
 */
const enqueue = (conn, channel, content) => {
  if (!conn.open) {
    return;
  }

  const whole = JSON.stringify({ id: channel.id, ...content });
  const { length } = whole;

  for (let from = 0; from < length; from += LIVE_PIECE_CHARS) {
    const to = from + LIVE_PIECE_CHARS;
    const text = whole.slice(from, to);
    const bytes = Buffer.byteLength(text);

    channel.queue.push({
      text,
      bytes,
      last: length > LIVE_PIECE_CHARS ? to >= length : undefined,
    });
    channel.waiting += bytes;
    conn.waiting += bytes;
  }

  pump(conn);

  if (conn.waiting > LIVE_QUEUE_BYTES) {
    const largest = conn.channels
      .values()
      .reduce((most, other) => (other.waiting > most.waiting ? other : most));

    discard(conn, largest);
    finish(conn, largest, { retry: true });
  }
};

/**
 * Ends a stream and tells the page, after what was sent before.
 *
 * @param {LiveConnection} conn - The connection
 * @param {LiveChannel} channel - The stream
 * @param {{ retry?: true, status?: number, error?: unknown }} outcome - Either
 * `retry`, once it had opened, or why it was refused
 * @returns {void}
 */
export const finish = (conn, channel, outcome) => {
  channel.done = true;
  channel.close?.();
  enqueue(conn, channel, { end: true, ...outcome });
};

/**
 * Stops a stream the page no longer wants, with what waits of it.
 *
 * @param {LiveConnection} conn - The connection
 * @param {LiveChannel} channel - The stream
 * @returns {void}
 */
export const drop = (conn, channel) => {
  discard(conn, channel);
  conn.channels.delete(channel.id);
  channel.done = true;
  channel.close?.();
};

/**
 * The socket as the output of the stream a route opens.
 *
 * @param {LiveConnection} conn - The connection
 * @param {LiveChannel} channel - The stream
 * @returns {NonNullable<LiveCall['output']>} The output, for `openSse`
 */
export const outputOf =
  (conn, channel) =>
  ({ close, ended }) => {
    /**
     * Whether the stream closed, closing it when the page or the socket went
     * before the route got to it.
     *
     * @returns {boolean} True once closed
     */
    const closed = () => {
      if (channel.done) {
        close();
      }

      return ended();
    };

    /**
     * Whether less waits than a turn takes. The console skips frames until
     * then, and a replay and the audit log wait.
     *
     * @returns {boolean} True when it does
     */
    const ready = () => !closed() && channel.waiting < LIVE_PIECE_CHARS;

    /** @type {StreamOutput} */
    const output = {
      closed,
      ready,

      /** Tells the page that the route opened its stream. */
      start() {
        channel.close = close;
        channel.opened = true;

        if (!closed()) {
          enqueue(conn, channel, { open: true });
        }
      },

      /**
       * Queues an event.
       *
       * @param {SseEvent} event - The event
       * @returns {boolean} False once closed or while too much waits
       */
      send({ id, event, data }) {
        if (closed()) {
          return false;
        }

        enqueue(conn, channel, {
          event,
          eventId: id === undefined ? undefined : String(id),
          data,
        });

        return ready();
      },

      /** Nothing: the socket has one heartbeat for all of its streams. */
      comment() {},

      /** Tells the page that the route closed its stream. */
      stop() {
        if (!channel.done) {
          finish(conn, channel, { retry: true });
        }
      },
    };

    return output;
  };
