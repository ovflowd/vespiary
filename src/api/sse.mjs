import { every } from '#core/schedule.mjs';

import { EVENT_SCOPE_RECHECK_MS, SSE_KEEPALIVE_MS } from './constants.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SseEvent, SseStream } from './types.d.ts' */

const LINE_BREAKS = /[\r\n]/g;

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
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
export const formatFrame = ({ id, event, data }) => {
  const text = typeof data === 'string' ? data : JSON.stringify(data);

  return [
    ...(id === undefined ? [] : [`id: ${id}`]),
    ...(event ? [`event: ${event.replaceAll(LINE_BREAKS, '')}`] : []),
    ...text.split(/\r?\n/).map(line => `data: ${line}`),
    '',
    '',
  ].join('\n');
};

/**
 * Hijacks the reply and turns it into a text/event-stream with keep-alive
 * comments.
 *
 * @param {FastifyRequest} request - The request, whose close ends the stream
 * @param {FastifyReply} reply - The reply to hijack
 * @param {{ streams?: Set<SseStream> }} [options] - A registry the stream
 * joins until closed, so server shutdown can end it
 * @returns {SseStream} The open stream
 */
export const openSse = (request, reply, options = {}) => {
  reply.hijack();

  const res = reply.raw;

  res.writeHead(200, SSE_HEADERS);
  res.write(': connected\n\n');

  /** @type {(() => void)[]} */
  const closers = [];
  let done = false;

  const keepalive = setInterval(
    () => res.write(': ping\n\n'),
    SSE_KEEPALIVE_MS
  );

  keepalive.unref();

  /** @type {SseStream} */
  const stream = {
    /**
     * Writes an event unless the stream closed.
     *
     * @param {SseEvent} event - The event to send
     * @returns {boolean} False once closed or when the socket buffer is full
     */
    send: event => !done && res.write(formatFrame(event)),

    /**
     * Writes a comment line, which clients ignore.
     *
     * @param {string} text - The comment; line breaks become spaces
     * @returns {void}
     */
    comment(text) {
      if (!done) {
        res.write(`: ${text.replaceAll(LINE_BREAKS, ' ')}\n\n`);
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
      clearInterval(keepalive);
      options.streams?.delete(stream);

      for (const listener of closers.splice(0)) {
        listener();
      }

      res.end();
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
    closed: () => done,
  };

  options.streams?.add(stream);
  request.raw.on('close', () => stream.close());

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
