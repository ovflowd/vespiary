import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';

import { LINE_MAX } from './constants.mjs';

/** @import { Readable, Writable } from 'node:stream' */
/** @typedef {(method: string, params: any) => void} OnNotification */
/** @typedef {(method: string, params: any) => unknown} OnRequest */

const LINE_BREAK = 0x0a;
const METHOD_NOT_FOUND = -32601;

const messageSchema = z.looseObject({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]).nullish(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number(), message: z.string() }).optional(),
});

/**
 * Cuts a stream into lines and stops at one that is too long, before it fills
 * the memory.
 *
 * @param {number} max - The longest line taken, in bytes
 * @param {(line: Buffer) => void} take - Gets each line without its break
 * @param {() => void} tooLong - Told once, after which nothing is read
 * @returns {(chunk: Buffer) => void} Takes the next chunk
 */
const lineReader = (max, take, tooLong) => {
  /** @type {Buffer[]} */
  let pending = [];
  let size = 0;

  /** @param {Buffer} part - Part of one line
   * @returns {boolean} Whether the line is still short enough */
  const keep = part => {
    size += part.length;
    pending.push(part);
    return size <= max;
  };

  return chunk => {
    let from = 0;
    while (size <= max && from < chunk.length) {
      const end = chunk.indexOf(LINE_BREAK, from);
      if (!keep(chunk.subarray(from, end === -1 ? chunk.length : end))) {
        pending = [];
        tooLong();
        return;
      }
      if (end === -1) {
        return;
      }
      const line = Buffer.concat(pending);
      pending = [];
      size = 0;
      take(line);
      from = end + 1;
    }
  };
};

/**
 * The requests that wait for their response, and why no more will come.
 *
 * @returns {{ expect: () => { id: number, answer: Promise<any> },
 * settle: (message: z.infer<typeof messageSchema>) => void,
 * fail: (error: Error) => void, failure: () => Error | undefined,
 * closed: Promise<Error> }} The table
 */
const pendingRequests = () => {
  /** @type {Map<number, PromiseWithResolvers<any>>} */
  const waiting = new Map();
  /** @type {PromiseWithResolvers<Error>} */
  const closed = Promise.withResolvers();
  /** @type {Error | undefined} */
  let failure;
  let sequence = 0;

  /** @returns {{ id: number, answer: Promise<any> }} A new request */
  const expect = () => {
    const id = ++sequence;
    const request = Promise.withResolvers();
    waiting.set(id, request);
    return { id, answer: request.promise };
  };

  /** @param {z.infer<typeof messageSchema>} response - A response */
  const settle = ({ id, result, error }) => {
    const request = waiting.get(Number(id));
    waiting.delete(Number(id));
    if (error) {
      request?.reject(unavailable(`the adapter said: ${error.message}`));
    } else {
      request?.resolve(result);
    }
  };

  /** @param {Error} error - Why nothing more can be read */
  const fail = error => {
    if (failure) {
      return;
    }
    failure = error;
    for (const request of waiting.values()) {
      request.reject(error);
    }
    waiting.clear();
    closed.resolve(error);
  };

  return {
    closed: closed.promise,
    /** @returns {Error | undefined} Why the connection ended, if it did */
    failure: () => failure,
    expect,
    settle,
    fail,
  };
};

/**
 * @param {ReturnType<typeof pendingRequests>} table - The connection's state
 * @param {Buffer} line - One line of the agent
 * @param {(message: z.infer<typeof messageSchema>) => void} answer - Takes the
 * message in it
 */
const takeLine = (table, line, answer) => {
  if (!line.length || table.failure()) {
    return;
  }
  try {
    answer(messageSchema.parse(JSON.parse(line.toString('utf8'))));
  } catch {
    table.fail(unavailable('the adapter sent a line that is not a message'));
  }
};

/**
 * The client side of the Agent Client Protocol over an agent's stdio: one JSON
 * message a line. The agent is outside code, so a line that is too long or is
 * not a message ends the connection.
 *
 * @param {object} options - The streams and what to do with what arrives
 * @param {Writable} options.input - The agent's stdin
 * @param {Readable} options.output - The agent's stdout
 * @param {OnNotification} options.onNotification - Gets each notification, in
 * order and before a later response resolves
 * @param {OnRequest} options.onRequest - Answers the agent's requests;
 * undefined for a method Vespiary does not serve
 * @param {number} [options.lineMax] - The longest line taken
 * @returns {{ request: (method: string, params: unknown) => Promise<any>,
 * notify: (method: string, params: unknown) => void, closed: Promise<Error> }}
 * The connection; `closed` resolves with why it ended
 */
export const createAcpClient = ({
  input,
  output,
  onNotification,
  onRequest,
  lineMax = LINE_MAX,
}) => {
  const table = pendingRequests();

  /** @param {Record<string, unknown>} message - What to send */
  const send = message => {
    if (!table.failure()) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }
  };

  /** @param {z.infer<typeof messageSchema>} message - One from the agent */
  const answer = message => {
    const { id, method, params } = message;
    if (method === undefined) {
      table.settle(message);
      return;
    }
    if (id === null || id === undefined) {
      onNotification(method, params);
      return;
    }

    const result = onRequest(method, params);
    const error = { code: METHOD_NOT_FOUND, message: 'Method not found' };
    send(result === undefined ? { id, error } : { id, result });
  };

  const read = lineReader(
    lineMax,
    line => takeLine(table, line, answer),
    () => table.fail(unavailable('the adapter sent a line that is too long'))
  );
  output.on('data', read);
  output.once('close', () =>
    table.fail(unavailable('the adapter stopped before it answered'))
  );
  output.once('error', table.fail);
  input.on('error', table.fail);

  return {
    closed: table.closed,
    /**
     * @param {string} method - What is asked
     * @param {unknown} params - With what
     * @returns {Promise<any>} The agent's result
     */
    request: (method, params) => {
      const failure = table.failure();
      if (failure) {
        return Promise.reject(failure);
      }
      const { id, answer: response } = table.expect();
      send({ id, method, params });
      return response;
    },
    /**
     * @param {string} method - What the agent is told
     * @param {unknown} params - With what
     * @returns {void}
     */
    notify: (method, params) => send({ method, params }),
  };
};
