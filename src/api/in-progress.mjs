import { invalid, VespiaryError } from '#core/errors.mjs';

import {
  MAX_IN_PROGRESS,
  MAX_OPEN_STREAMS,
  RETRY_AFTER_SEC,
} from './constants.mjs';
import { liveCall } from './sse.mjs';

/**
 * @import {
 *   FastifyInstance,
 *   FastifyReply,
 *   FastifyRequest,
 *   RouteHandlerMethod,
 * } from 'fastify'
 */
/** @import { Auth, InProgress } from './types.d.ts' */

/**
 * Who a request counts for: the person, whatever they sign in with, else the
 * token.
 *
 * @param {Auth} auth - The caller
 * @returns {string} The key
 */
export const callerOf = auth =>
  auth.personId ?? auth.tokenId ?? auth.sessionKey ?? auth.actor;

/**
 * Adds to a caller's count.
 *
 * @param {Map<string, number>} counts - The counts
 * @param {string} key - The caller
 * @param {number} add - How many
 * @returns {() => void} Takes them off again, once
 */
const take = (counts, key, add) => {
  let held = add;
  counts.set(key, (counts.get(key) ?? 0) + held);

  return () => {
    const left = (counts.get(key) ?? 0) - held;
    held = 0;

    if (left > 0) {
      counts.set(key, left);
    } else {
      counts.delete(key);
    }
  };
};

/**
 * Counts what each caller has under way: answers not sent yet, work that goes
 * on, also for a caller who hung up, and event streams held open.
 *
 * @returns {InProgress} The counts
 */
const createInProgress = () => {
  /** @type {Map<string, number>} */
  const answers = new Map();
  /** @type {Map<string, number>} */
  const running = new Map();
  /** @type {Map<string, number>} */
  const streams = new Map();

  return {
    /**
     * Whether a caller has room for more.
     *
     * @param {string} key - The caller
     * @param {number} add - How many more
     * @returns {boolean} True when they fit
     */
    fits: (key, add) =>
      Math.max(answers.get(key) ?? 0, running.get(key) ?? 0) + add <=
      MAX_IN_PROGRESS,
    /**
     * Counts answers to come.
     *
     * @param {string} key - The caller
     * @param {number} add - How many
     * @returns {() => void} Ends the count
     */
    answer: (key, add) => take(answers, key, add),
    /**
     * Counts work under way.
     *
     * @param {string} key - The caller
     * @param {number} [add] - How much
     * @returns {() => void} Ends the count
     */
    work: (key, add = 1) => take(running, key, add),
    /**
     * Counts an event stream.
     *
     * @param {string} key - The caller
     * @returns {(() => void) | undefined} Ends the count, or nothing when the
     * caller has `MAX_OPEN_STREAMS`
     */
    stream: key =>
      (streams.get(key) ?? 0) < MAX_OPEN_STREAMS
        ? take(streams, key, 1)
        : undefined,
  };
};

/**
 * Whether a request is not counted: the local CLI's, a node's, one for a
 * static file, which skips the rate limit too, or one that opens a stream on
 * the dashboard's socket, which bounds its own.
 *
 * @param {FastifyRequest} request - The request
 * @param {Auth} auth - Its caller
 * @returns {boolean} True when it is not counted
 */
const isLeftOut = (request, auth) =>
  request.isSocket ||
  auth.role === 'node' ||
  liveCall.getStore() !== undefined ||
  /** @type {{ rateLimit?: unknown }} */ (request.routeOptions.config)
    .rateLimit === false;

/**
 * What a handler resolves to, once its count is ended.
 *
 * @param {Promise<unknown>} result - What the handler returned
 * @param {() => void} end - Ends the count
 * @returns {Promise<unknown>} The same
 */
const settled = async (result, end) => {
  try {
    const value = await result;

    return value;
  } finally {
    end();
  }
};

/**
 * Ends a request's count of work once its handler is done. Fastify sends
 * nothing for a handler that returns nothing to a caller who hung up, so
 * `onSend` alone would count such a request for ever.
 *
 * @param {RouteHandlerMethod} handler - A route's handler
 * @param {WeakMap<FastifyRequest, () => void>} working - What ends each count
 * @returns {RouteHandlerMethod} The handler
 */
const ending = (handler, working) =>
  /**
   * @this {FastifyInstance}
   * @param {FastifyRequest} request - The request
   * @param {FastifyReply} reply - Its reply
   * @returns {unknown} What the handler returns
   */
  function (request, reply) {
    const result = handler.call(this, request, reply);

    return result instanceof Promise
      ? settled(result, () => working.get(request)?.())
      : result;
  };

/**
 * The error of a caller who has too much under way.
 *
 * @param {FastifyReply} reply - Told when to ask again
 * @param {string} message - What there is too much of
 * @returns {VespiaryError} `E_RATE_LIMITED`
 */
const tooMany = (reply, message) => {
  reply.header('retry-after', RETRY_AFTER_SEC);

  return new VespiaryError('E_RATE_LIMITED', message);
};

/**
 * Refuses a caller who has `MAX_IN_PROGRESS` requests under way, or
 * `MAX_OPEN_STREAMS` event streams open. The local CLI, nodes and static files
 * are left out, and so is a request without a caller.
 *
 * A route says in `config.inProgress` how many requests a body holds, and with
 * `ownWork` that it counts its work itself, as one that hijacks the reply has
 * to.
 *
 * @param {FastifyInstance} app - The Fastify instance, before its routes
 * @returns {void}
 */
export const registerInProgress = app => {
  const inProgress = createInProgress();
  /** @type {WeakMap<FastifyRequest, () => void>} */
  const working = new WeakMap();

  app.decorate('inProgress', inProgress);

  app.addHook('onRoute', route => {
    route.handler = ending(route.handler, working);
  });

  app.addHook('preHandler', async (request, reply) => {
    const { auth } = request;
    const { inProgress: route } = request.routeOptions.config;

    if (!auth || isLeftOut(request, auth)) {
      return;
    }

    const weight = route?.weigh?.(request.body) ?? 1;

    if (weight > MAX_IN_PROGRESS) {
      throw invalid(`a batch holds at most ${MAX_IN_PROGRESS} requests`);
    }

    if (!weight) {
      return;
    }

    const key = callerOf(auth);

    if (!inProgress.fits(key, weight)) {
      throw tooMany(
        reply,
        `at most ${MAX_IN_PROGRESS} requests may be under way at once: wait for one to finish`
      );
    }

    // One already gone would never say that it closed.
    const answered = reply.raw.destroyed
      ? undefined
      : inProgress.answer(key, weight);
    const done = route?.ownWork ? undefined : inProgress.work(key, weight);

    if (answered) {
      reply.raw.once('close', answered);
      reply.raw.once('finish', answered);
    }

    if (done) {
      working.set(request, done);
    }

    /** Takes the request off both counts, and counts its answer as a stream. */
    request.countAsStream = () => {
      // One already gone holds nothing, and would never say that it closed.
      if (!reply.raw.destroyed) {
        const closed = inProgress.stream(key);

        if (!closed) {
          throw tooMany(
            reply,
            `at most ${MAX_OPEN_STREAMS} event streams may be open at once: close one`
          );
        }

        // Not when the stream ends: what was written is held until it is sent.
        reply.raw.once('close', closed);
        reply.raw.once('finish', closed);
      }

      answered?.();
      done?.();
    };
  });

  app.addHook('onSend', async (request, _reply, payload) => {
    working.get(request)?.();

    return payload;
  });
};
