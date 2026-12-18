import { z } from 'zod';

import { requireRead } from '../auth/guard.mjs';
import { REPLAY_PAGE } from '../constants.mjs';
import { mountRoutes, queryList, validate } from '../helpers.mjs';
import { openSse } from '../sse.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { RouteContext, RouteSpec, SseStream } from '../types.d.ts' */

export const streamQuery = z.object({
  since: z.coerce.number().int().min(0).optional(),
  types: queryList,
});

export const recentQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  types: queryList,
});

/**
 * Whether an event matches a type filter.
 *
 * @param {VespiaryEvent} event - The event
 * @param {string[] | undefined} types - Exact types, or prefixes ending in
 * `.` or `.*`; empty matches everything
 * @returns {boolean} True when the event passes the filter
 */
const matches = (event, types) => {
  if (!types?.length) {
    return true;
  }

  return types.some(type =>
    type.endsWith('.') || type.endsWith('.*')
      ? event.type.startsWith(type.replace(/\*$/, ''))
      : event.type === type
  );
};

/**
 * An event as the stream sends it.
 *
 * @param {VespiaryEvent} event - The event
 * @returns {{ id: number, event: string, data: Record<string, unknown> }} The
 * SSE frame fields
 */
const frame = event => ({
  id: event.id,
  event: event.type,
  data: {
    id: event.id,
    at: event.at,
    type: event.type,
    nodeId: event.nodeId,
    subject: event.subjectKind
      ? { kind: event.subjectKind, id: event.subjectId }
      : null,
    data: event.data,
  },
});

/**
 * An event as the stream's data carries it.
 *
 * @param {VespiaryEvent} event - The event
 * @returns {Record<string, unknown>} The event's public fields
 */
const eventData = event => frame(event).data;

/**
 * The newest events (exact types), newest first, in the shape the stream
 * sends: the dashboard seeds its activity feed with them, since the stream
 * itself only replays from a known id.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ events: Record<string, unknown>[] }>} The events
 */
const recentEvents = async (ctx, request) => {
  const query = validate(recentQuery, request.query, 'query');
  const recent = await ctx.services.eventsLog.recent(query);

  return { events: recent.map(eventData) };
};

/**
 * Where a stream resumes: `?since`, else a valid `Last-Event-ID`.
 *
 * @param {FastifyRequest} request - The request
 * @param {number | undefined} since - The `?since` query value
 * @returns {number | undefined} The last event id the client has
 */
const resumeFrom = (request, since) => {
  const lastEventId = Number(request.headers['last-event-id']);

  if (since !== undefined) {
    return since;
  }

  return Number.isInteger(lastEventId) && lastEventId >= 0
    ? lastEventId
    : undefined;
};

/**
 * Sends the stored events after `since`, page by page.
 *
 * @param {RouteContext} ctx - The route context
 * @param {{ stream: SseStream, since: number, types: string[] | undefined }}
 * replay - The stream, the last event id the client has and the type filter
 * @returns {Promise<Set<number>>} The ids sent
 */
const replayStored = async (ctx, { stream, since, types }) => {
  /** @type {Set<number>} */
  const replayed = new Set();
  let after = since;

  for (;;) {
    const page = await ctx.services.eventsLog.list({
      after,
      limit: REPLAY_PAGE,
      types,
    });

    for (const event of page) {
      if (stream.closed()) {
        return replayed;
      }

      replayed.add(event.id);
      stream.send(frame(event));
    }

    if (page.length < REPLAY_PAGE) {
      return replayed;
    }

    after = /** @type {VespiaryEvent} */ (page.at(-1)).id;
  }
};

/**
 * Replays from the events table after `since` (or Last-Event-ID), then
 * streams live. Live events that arrive while the replay runs are buffered
 * and flushed afterwards, so nothing falls in the gap.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply to hijack
 * @returns {Promise<void>}
 */
const streamEvents = async (ctx, request, reply) => {
  const query = validate(streamQuery, request.query, 'query');
  const since = resumeFrom(request, query.since);
  const stream = openSse(request, reply, { streams: ctx.streams });

  /** @type {VespiaryEvent[] | null} */
  let buffer = [];

  const unsubscribe = ctx.events.on('*', event => {
    if (buffer) {
      buffer.push(event);
    } else if (matches(event, query.types)) {
      stream.send(frame(event));
    }
  });

  stream.onClose(unsubscribe);

  /** @type {Set<number>} */
  let replayed = new Set();

  try {
    if (since !== undefined) {
      replayed = await replayStored(ctx, { stream, since, types: query.types });
    }
  } catch (error) {
    request.log.warn({ err: error }, 'event replay failed');
    stream.close();

    return;
  }

  const pending = buffer;

  buffer = null;

  for (const event of pending) {
    const seen =
      (since !== undefined && event.id <= since) || replayed.has(event.id);

    if (!seen && matches(event, query.types)) {
      stream.send(frame(event));
    }
  }
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/events/recent',
    preHandler: requireRead(),
    handler: recentEvents,
  },
  {
    method: 'GET',
    url: '/events',
    preHandler: requireRead(),
    handler: streamEvents,
  },
];

/**
 * The event feed: recent events and the live stream.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerEventRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
