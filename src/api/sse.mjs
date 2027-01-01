import { AsyncLocalStorage } from 'node:async_hooks';

import { every } from '#core/schedule.mjs';

import { EVENT_SCOPE_RECHECK_MS, SSE_KEEPALIVE_MS } from './constants.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { LiveCall, SseEvent, SseStream, StreamOutput } from './types.d.ts' */

/**
 * What the dashboard's socket (`live.mjs`) runs a route for. A stream route
 * opens its stream as ever, and with an `output` here it goes there.
 *
 * @type {AsyncLocalStorage<LiveCall>}
 */
export const liveCall = new AsyncLocalStorage();

/**
 * @typedef {{
 * write: (frame: string) => boolean,
 * close: () => void,
 * drain: () => void,
 * abort: () => void,
 * closed: () => boolean,
 * ready: () => boolean,
 * stop: () => void
 * }} Transport
 */

const LINE_BREAKS = /[\r\n]/g;

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
};

/**
 * Serializes an event as one text/event-stream frame.
 *
 * @param {SseEvent} event - The id, name and data of the event
 * @returns {string} The frame, terminated by a blank line
 */
const formatFrame = ({ id, event, data }) => {
  const text = typeof data === 'string' ? data : JSON.stringify(data);

  return [
    ...(id === undefined ? [] : [`id: ${id}`]),
    ...(event ? [`event: ${event.replaceAll(LINE_BREAKS, '')}`] : []),
    ...text.split(/\r?\n/).map(line => `data: ${line}`),
    '',
    '',
  ].join('\n');
};

/** @typedef {{ streams?: Set<SseStream>, stallMs?: number, maxBytes?: number }} Options */

/**
 * @param {FastifyRequest['raw']} req - Request socket lifecycle
 * @param {FastifyReply['raw']} res - Response
 * @param {Options} options - Output bounds
 * @param {{close:()=>void,ended:()=>boolean}} state - Stream lifecycle
 * @returns {Transport} The writer and lifecycle controls for a single response.
 */
const transport = (req, res, options, { close, ended }) => {
  /** @type {NodeJS.Timeout | undefined} */
  let stall;
  const keepalive = setInterval(() => write(': ping\n\n'), SSE_KEEPALIVE_MS);
  keepalive.unref();

  /** Resume only after Node has flushed the blocked write. */
  const drain = () => {
    clearTimeout(stall);
    stall = undefined;
  };

  /** Destroy queued output on a timeout or transport failure. */
  const abort = () => {
    res.destroy();
    close();
  };

  /**
   * Check even if the close event preceded registration.
   * @returns {boolean} True when the connection can no longer accept output.
   */
  const closed = () => {
    if (req.destroyed || res.destroyed || res.writableEnded) {
      close();
    }
    return ended();
  };

  /**
   * Bound the time spent waiting for a slow client.
   * @returns {false} Signals backpressure to the producer.
   */
  const blocked = () => {
    if (!stall) {
      stall = setTimeout(abort, options.stallMs ?? 30_000);
      stall.unref();
    }
    return false;
  };

  /**
   * @param {string} frame - Complete wire frame
   * @returns {boolean} True if the producer can continue writing.
   */
  const write = frame => {
    if (closed() || stall || res.writableNeedDrain) {
      return ended() ? false : blocked();
    }
    if (
      res.writableLength + Buffer.byteLength(frame) >
      (options.maxBytes ?? 4 * 1024 * 1024)
    ) {
      abort();
      return false;
    }
    try {
      return res.write(frame) || blocked();
    } catch {
      abort();
      return false;
    }
  };

  return {
    write,
    close,
    drain,
    abort,
    closed,
    /**
     * Check backpressure before writing another frame.
     * @returns {boolean} True while the connection can accept another frame.
     */
    ready: () => !closed() && !stall && !res.writableNeedDrain,
    /** Release timers and queued callbacks. */
    stop() {
      clearInterval(keepalive);
      drain();
      res.off('drain', drain);
    },
  };
};

/**
 * Register transport handlers before the first write.
 * @param {FastifyRequest['raw']} req - Request
 * @param {FastifyReply['raw']} res - Response
 * @param {ReturnType<typeof transport>} io - Bounded writer
 */
const connect = (req, res, io) => {
  req.once('close', io.close);
  req.once('error', io.abort);
  res.once('close', io.close);
  res.once('finish', io.close);
  res.once('error', io.abort);
  res.on('drain', io.drain);
  if (!io.closed()) {
    try {
      res.writeHead(200, SSE_HEADERS);
      io.write(': connected\n\n');
    } catch {
      io.abort();
    }
  }
};

/**
 * The response as a stream's output.
 *
 * @param {FastifyRequest['raw']} req - Request
 * @param {FastifyReply['raw']} res - Response
 * @param {Options} options - Output bounds
 * @param {{close:()=>void,ended:()=>boolean}} lifecycle - Stream lifecycle
 * @returns {StreamOutput} The output
 */
const responseOutput = (req, res, options, lifecycle) => {
  const io = transport(req, res, options, lifecycle);

  return {
    closed: io.closed,
    ready: io.ready,
    stop: io.stop,
    /**
     * Sends the headers.
     *
     * @returns {void} Nothing; the response is opened.
     */
    start: () => connect(req, res, io),
    /**
     * @param {SseEvent} event - The event to write
     * @returns {boolean} Whether the event was taken.
     */
    send(event) {
      if (!io.ready()) {
        // Ordered event feeds must reconnect and resume instead of losing data.
        io.abort();
        return false;
      }
      return io.write(formatFrame(event));
    },
    /**
     * @param {string} text - The comment to write
     * @returns {undefined} Nothing; the comment is written.
     */
    comment: text =>
      void io.write(`: ${text.replaceAll(LINE_BREAKS, ' ')}\n\n`),
  };
};

/**
 * Hijacks the reply and turns it into a text/event-stream with keep-alive
 * comments, or, when the dashboard's socket asked, into frames there.
 *
 * @param {FastifyRequest} request - The request, whose close ends the stream
 * @param {FastifyReply} reply - The reply to hijack
 * @param {Options} [options] - A registry the stream
 * joins until closed, so server shutdown can end it
 * @returns {SseStream} The open stream
 */
export const openSse = (request, reply, options = {}) => {
  // A stream stays open for as long as its page, so it is counted by itself.
  request.countAsStream?.();
  reply.hijack();

  const res = reply.raw;

  /** @type {(() => void)[]} */
  const closers = [];
  let done = false;
  /**
   * Check the lifecycle flag without inspecting the socket.
   * @returns {boolean} True after the stream's lifecycle has ended.
   */
  const ended = () => done;
  /** @type {SseStream} */
  const stream = {
    /**
     * Writes an event unless the stream closed.
     *
     * @param {SseEvent} event - The event to send
     * @returns {boolean} False once closed or when the socket buffer is full
     */
    send: event => io.send(event),

    /**
     * Writes a comment line, which clients ignore.
     *
     * @param {string} text - The comment; line breaks become spaces
     * @returns {void}
     */
    comment(text) {
      if (!done) {
        io.comment(text);
      }
    },

    /**
     * Ends the stream and runs the close listeners, once.
     *
     * @returns {void}
     */
    close() {
      if (done) {
        return;
      }

      done = true;
      io.stop();
      options.streams?.delete(stream);

      for (const listener of closers.splice(0)) {
        listener();
      }

      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    },

    /**
     * Runs a listener when the stream closes, at once when it already has.
     *
     * @param {() => void} listener - The cleanup to run
     * @returns {void}
     */
    onClose(listener) {
      if (done) {
        listener();
      } else {
        closers.push(listener);
      }
    },

    /**
     * Whether the stream has closed.
     *
     * @returns {boolean} True once closed
     */
    closed: () => io.closed(),
    /**
     * Check backpressure before resuming the producer.
     * @returns {boolean} True while the stream can accept another frame.
     */
    ready: () => io.ready(),
  };

  const output = liveCall.getStore()?.output;
  const lifecycle = { close: stream.close, ended };
  const io = output
    ? output(lifecycle)
    : responseOutput(request.raw, res, options, lifecycle);
  options.streams?.add(stream);
  if (output) {
    // Nothing more comes this way, and the socket waits for the answer.
    res.end();
  }
  io.start();
  return stream;
};

/**
 * Ends a stream once its caller's access changes, checked every
 * `EVENT_SCOPE_RECHECK_MS` while no event arrives too.
 *
 * @param {SseStream} stream - The stream
 * @param {() => Promise<boolean>} holds - The check of the caller's access
 * @param {(error: unknown) => void} onError - Called when the check fails
 * @returns {void}
 */
export const closeWhenAccessEnds = (stream, holds, onError) => {
  const timer = every(
    EVENT_SCOPE_RECHECK_MS,
    async () => {
      const holding = await holds();

      if (!holding) {
        stream.close();
      }
    },
    onError
  );

  stream.onClose(() => clearInterval(timer));
};
