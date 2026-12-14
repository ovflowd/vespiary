/** @import { FastifyReply, FastifyRequest } from 'fastify' */

const KEEPALIVE_MS = 15_000;

/**
 * @typedef {object} SseStream
 * @property {(event: { id?: number | string, event?: string, data: unknown }) => boolean} send
 * @property {(text: string) => void} comment
 * @property {() => void} close
 * @property {(fn: () => void) => void} onClose
 * @property {() => boolean} closed
 */

/**
 * Hijacks the reply and turns it into a text/event-stream with keep-alive comments.
 * @param {FastifyRequest} request
 * @param {FastifyReply} reply
 * @param {{ streams?: Set<SseStream> }} [options]  register the stream so server shutdown can end it
 * @returns {SseStream}
 */
export function openSse(request, reply, options = {}) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  res.write(": connected\n\n");
  /** @type {(() => void)[]} */
  const closers = [];
  let done = false;
  const keepalive = setInterval(() => {
    if (!done) res.write(": ping\n\n");
  }, KEEPALIVE_MS);
  keepalive.unref();

  /** @type {SseStream} */
  const stream = {
    send({ id, event, data }) {
      if (done) return false;
      let frame = "";
      if (id !== undefined) frame += `id: ${id}\n`;
      if (event) frame += `event: ${event.replace(/[\r\n]/g, "")}\n`;
      const text = typeof data === "string" ? data : JSON.stringify(data);
      for (const line of text.split(/\r?\n/)) frame += `data: ${line}\n`;
      return res.write(`${frame}\n`);
    },
    comment(text) {
      if (!done) res.write(`: ${text.replace(/[\r\n]/g, " ")}\n\n`);
    },
    close() {
      if (done) return;
      done = true;
      clearInterval(keepalive);
      options.streams?.delete(stream);
      for (const fn of closers.splice(0)) fn();
      res.end();
    },
    onClose(fn) {
      if (done) fn();
      else closers.push(fn);
    },
    closed: () => done,
  };
  options.streams?.add(stream);
  request.raw.on("close", () => stream.close());
  return stream;
}
