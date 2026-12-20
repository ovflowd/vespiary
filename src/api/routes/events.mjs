import { z } from 'zod';

import {
  ADMIN_EVENT_TYPES,
  categoryOf,
  levelName,
  levelOf,
} from '#services/log-levels.mjs';
import { publicEventData } from '#services/logs.mjs';

import { requireRead } from '../auth/guard.mjs';
import { accessHolds, eventScope } from '../auth/scope.mjs';
import { RECENT_SCAN_PAGES, REPLAY_PAGE } from '../constants.mjs';
import { continuation } from '../continuation.mjs';
import { authOf, mountRoutes, queryList, validate } from '../helpers.mjs';
import { closeWhenAccessEnds, openSse } from '../sse.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Auth, RouteContext, RouteSpec, SseStream } from '../types.d.ts' */

/** @typedef {(event: VespiaryEvent) => Promise<VespiaryEvent | null>} EventFilter */
/** @typedef {NonNullable<Awaited<ReturnType<typeof eventScope>>>} EventScope */

export const streamQuery = z.object({
  since: z.coerce.number().int().min(0).optional(),
  types: queryList,
});

/** Events about one person's dashboard chat, for their sessions only. */
const PRIVATE_PREFIX = 'webchat.';

export const recentQuery = z.object({
  before: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(10).max(100).default(20),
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
    data: event.type.startsWith(PRIVATE_PREFIX)
      ? event.data
      : publicEventData(event.data),
    level: levelName(event.level ?? levelOf(event.type, event.data)),
    category: categoryOf(event.type),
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
 * The newest events a caller limited to some projects may hear of: it reads
 * further back, a page at a time, for those the others hid, up to
 * `RECENT_SCAN_PAGES` pages.
 *
 * @param {RouteContext} ctx - The route context
 * @param {{ limit: number,before?:number, types?: string[] }} query - How many, and types
 * @param {EventFilter} filter - What the caller may hear of an event
 * @returns {Promise<{events:VespiaryEvent[], next:number|null, exhausted?:false, scanned?:number}>} The events and scan boundary
 */
const recentInScope = async (ctx, query, filter) => {
  /** @type {VespiaryEvent[]} */
  const kept = [];
  /** @type {number | undefined} */
  let before = query.before;

  for (let page = 0; page < RECENT_SCAN_PAGES; page++) {
    const events = await ctx.services.eventsLog.recent({
      before,
      ...(query.types?.length === 1 && query.types[0] === 'alert'
        ? { types: query.types }
        : {}),
      limit: REPLAY_PAGE,
    });

    for (const event of events) {
      const shown = await filter(event);

      if (shown && (!query.types?.length || query.types.includes(shown.type))) {
        kept.push(shown);
      }

      if (kept.length === query.limit) {
        return { events: kept, next: event.id };
      }
    }

    if (events.length < REPLAY_PAGE) {
      return { events: kept, next: null };
    }

    before = events.at(-1)?.id;
  }

  return {
    events: kept,
    next: before ?? null,
    exhausted: false,
    scanned: RECENT_SCAN_PAGES * REPLAY_PAGE,
  };
};

/**
 * The newest events (exact types), newest first, in the shape the stream
 * sends: the dashboard seeds its activity feed with them, since the stream
 * itself only replays from a known id. A caller limited to some projects
 * gets only those about them (`eventScope`).
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ events: Record<string, unknown>[],next:string|null, exhausted?:false, scanned?:number }>} The events
 */
const recentEvents = async (ctx, request) => {
  const query = validate(recentQuery, request.query, 'query');
  const auth = authOf(request);
  const scope = await eventScope(ctx.services, auth);
  const filter = callerFilter(auth, scope);
  const cursor = continuation(ctx.clock, auth, scope?.projects, {
    events: query.types ?? [],
  });
  let before;
  if (query.before) {
    // Existing clients can also anchor a page at a known event id.
    before = /^\d{1,16}$/u.test(query.before)
      ? validate(z.coerce.number().int().positive(), query.before, 'query')
      : Number(cursor.decode(query.before));
  }
  const selection = { ...query, before };
  if (filter) {
    const { events, next, ...scan } = await recentInScope(
      ctx,
      selection,
      filter
    );
    return {
      ...scan,
      events: events.map(eventData),
      next: cursor.encode(next),
    };
  }
  const events = await ctx.services.eventsLog.recent(selection);
  return {
    events: events.map(eventData),
    next: cursor.encode(
      events.length === query.limit ? (events.at(-1)?.id ?? null) : null
    ),
  };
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
 * An event as a caller may hear of it.
 *
 * @param {EventFilter | null} filter - The caller's scope, null for all
 * @param {VespiaryEvent} event - The event
 * @returns {Promise<VespiaryEvent | null>} The event, or null to leave out
 */
const heard = async (filter, event) => (filter ? filter(event) : event);

/**
 * What a caller may hear of an event: everything for an admin within their
 * scope, and for anyone else nothing of the types only admins read.
 *
 * @param {Auth} auth - The caller
 * @param {EventScope | null} scope - The caller's scope, null for all
 * @returns {EventFilter | null} The filter, null for every event as is
 */
const callerFilter = (auth, scope) => {
  if (auth.role === 'admin') {
    return scope?.filter ?? null;
  }

  return async event =>
    ADMIN_EVENT_TYPES.includes(event.type)
      ? null
      : heard(scope?.filter ?? null, event);
};

/**
 * What a caller may hear of a live event: a dashboard chat event only when it
 * is about their own thread, whoever they are (admins included), and any
 * other event as `filter` says. Chat events are never stored, so a replay
 * never meets one.
 *
 * @param {Auth} auth - The caller
 * @param {EventFilter | null} filter - What they may hear of other events
 * @returns {EventFilter} The filter
 */
const liveFilter = (auth, filter) => async event => {
  if (event.type.startsWith(PRIVATE_PREFIX)) {
    const own =
      auth.via === 'web' &&
      Boolean(auth.personId) &&
      event.data.personId === auth.personId;

    return own ? event : null;
  }

  return heard(filter, event);
};

/**
 * Sends the stored events after `since`, page by page, as the caller may hear
 * of them.
 *
 * @param {RouteContext} ctx - The route context
 * @param
 * {{ stream: SseStream, since: number, types: string[] | undefined, filter: EventFilter | null }}
 * replay - The stream, the last event id the client has, the type filter and
 * the caller's scope
 * @returns {Promise<Set<number>>} The ids read
 */
const replayStored = async (ctx, { stream, since, types, filter }) => {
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

      const shown = await heard(filter, event);

      if (shown) {
        stream.send(frame(shown));
      }
    }

    if (page.length < REPLAY_PAGE) {
      return replayed;
    }

    after = /** @type {VespiaryEvent} */ (page.at(-1)).id;
  }
};

/**
 * A sender of live events in their order, each as the caller may hear of it,
 * once its access still holds (`accessHolds`): a caller limited to some
 * projects is sent an event once its subject is looked up, and the events
 * after it wait for that. Once the caller's session, token or permissions
 * change the stream ends, and the browser reconnects under the new ones.
 *
 * @param {SseStream} stream - The stream
 * @param {{ filter: EventFilter | null, holds: () => Promise<boolean> }}
 * access - What the caller may hear, null for all, and the check of its access
 * @param {(error: unknown) => void} onError - Called when a lookup fails
 * @returns {(event: VespiaryEvent) => void} The sender
 */
const liveSender = (stream, { filter, holds }, onError) => {
  /** @type {Promise<void>} */
  let previous = Promise.resolve();

  /**
   * Sends one event once the one before it went out.
   *
   * @param {VespiaryEvent} event - The event
   * @param {Promise<void>} before - The previous event's sending
   * @returns {Promise<void>}
   */
  const sendAfter = async (event, before) => {
    await before;

    try {
      const holding = await holds();

      if (!holding) {
        stream.close();

        return;
      }

      const shown = await heard(filter, event);

      if (shown && !stream.closed()) {
        stream.send(frame(shown));
      }
    } catch (error) {
      onError(error);
    }
  };

  return event => {
    previous = sendAfter(event, previous);
  };
};

/**
 * Replays from the events table after `since` (or Last-Event-ID), then
 * streams live. Live events that arrive while the replay runs are buffered
 * and flushed afterwards, so nothing falls in the gap. A caller limited to
 * some projects hears only of those (`eventScope`).
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply to hijack
 * @returns {Promise<void>}
 */
const streamEvents = async (ctx, request, reply) => {
  const query = validate(streamQuery, request.query, 'query');
  const since = resumeFrom(request, query.since);
  const auth = authOf(request);
  const scope = await eventScope(ctx.services, auth);
  const filter = callerFilter(auth, scope);
  const holds = await accessHolds(ctx.services, auth);
  const stream = openSse(request, reply, { streams: ctx.streams });
  /**
   * Ends the stream when a lookup of the caller's access or scope fails.
   *
   * @param {unknown} error - The failure
   * @returns {void}
   */
  const fail = error => {
    request.log.warn({ err: error }, 'event scope lookup failed');
    stream.close();
  };
  const send = liveSender(
    stream,
    { filter: liveFilter(auth, filter), holds },
    fail
  );

  closeWhenAccessEnds(stream, holds, fail);

  /** @type {VespiaryEvent[] | null} */
  let buffer = [];

  const unsubscribe = ctx.events.on('*', event => {
    if (buffer) {
      buffer.push(event);
    } else if (matches(event, query.types)) {
      send(event);
    }
  });

  stream.onClose(unsubscribe);

  /** @type {Set<number>} */
  let replayed = new Set();

  try {
    if (since !== undefined) {
      replayed = await replayStored(ctx, {
        stream,
        since,
        types: query.types,
        filter,
      });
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
      send(event);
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
