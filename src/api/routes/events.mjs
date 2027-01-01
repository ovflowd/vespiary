import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import { isGranted } from '#access/groups.mjs';
import { forbidden } from '#core/errors.mjs';
import { categoryOf, levelName, levelOf } from '#services/log-levels.mjs';
import { publicEventData } from '#services/logs/redaction.mjs';
import {
  alertProject,
  alertProjects,
  canReadAlert,
} from '#services/notification-posts.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { callerFilter, PRIVATE_PREFIX } from '../auth/event-filter.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import {
  assertMayIn,
  hasAction,
  holdsEverywhere,
  isPerson,
  principalOf,
  readerOf,
} from '../auth/rights.mjs';
import { eventScope } from '../auth/scope/events.mjs';
import { accessHolds } from '../auth/scope/stream-access.mjs';
import {
  RECENT_SCAN_PAGES,
  REPLAY_PAGE,
  REPLAY_WAIT_MS,
} from '../constants.mjs';
import { continuation } from '../continuation.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryList } from '../query-schemas.mjs';
import { replayPage } from '../replay-turns.mjs';
import { closeWhenAccessEnds, liveCall, openSse } from '../sse.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Auth, RouteContext, RouteSpec, SseStream } from '../types.d.ts' */

/** @import { EventView } from '../auth/scope/events.mjs' */
export const streamQuery = z.object({
  since: z.coerce.number().int().min(0).optional(),
  types: queryList,
});

export const recentQuery = z.object({
  before: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  types: queryList,
  alerts: z.enum(['open', 'history']).optional(),
});

export const dismissBody = z.strictObject({
  ids: z.array(z.number().int().positive()).min(1).max(500),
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
 * @param {{ limit: number,before?:number, types?: string[], alerts?: 'open'|'history', admin:boolean }} query - How many, and types
 * @param {EventView} view - What the caller may hear of an event
 * @returns {Promise<{events:VespiaryEvent[], next:number|null, exhausted?:false, scanned?:number}>} The events and scan boundary
 */
const recentInScope = async (ctx, query, view) => {
  /** @type {VespiaryEvent[]} */
  const kept = [];
  /** @type {number | undefined} */
  let before = query.before;

  for (let page = 0; page < RECENT_SCAN_PAGES; page++) {
    const events = await ctx.services.eventsLog.recent({
      before,
      alerts: query.alerts,
      limit: REPLAY_PAGE,
      types: query.admin ? query.types : undefined,
    });

    const wanted = events.filter(event => matches(event, query.types));

    await view.load(wanted);

    for (const event of wanted) {
      const shown = await view.filter(event);

      if (shown) {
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
 * The events as sent, each alert saying whether a person who is no owner may
 * dismiss it, as `closable` decides: the dashboard offers only those.
 *
 * @param {RouteContext['services']} services - Jobs and projects
 * @param {Auth} auth - The caller
 * @param {VespiaryEvent[]} events - Events the caller may read
 * @returns {Promise<Record<string, unknown>[]>} Their public fields
 */
const listed = async (services, auth, events) => {
  if (!isPerson(auth) || auth.role === 'admin' || !hasAction(auth, 'operate')) {
    return events.map(eventData);
  }

  const projectOf = await alertProjects(services, events);

  return events.map(event => {
    if (event.type !== 'alert') {
      return eventData(event);
    }

    const project = projectOf(event);
    const dismissible = project
      ? isGranted(principalOf(auth), 'operate', project)
      : holdsEverywhere(auth, 'operate');

    return { ...eventData(event), dismissible };
  });
};

/**
 * The newest events, newest first, in the shape the stream sends: the
 * dashboard seeds its activity feed with them, since the stream itself only
 * replays from a known id. A caller limited to some projects gets only those
 * about them (`eventScope`).
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ events: Record<string, unknown>[],next:string|null, exhausted?:false, scanned?:number }>} The events
 */
const recentEvents = async (ctx, request) => {
  const query = validate(recentQuery, request.query, 'query');
  const auth = authOf(request);
  const scope = await eventScope(ctx.services, auth);
  const view = callerFilter(auth, ctx.services, scope);
  const cursor = continuation(ctx.clock, auth, scope?.projects, {
    events: query.types ?? [],
    alerts: query.alerts,
  });
  let before;
  if (query.before) {
    // Existing clients can also anchor a page at a known event id.
    before = /^\d{1,16}$/u.test(query.before)
      ? validate(z.coerce.number().int().positive(), query.before, 'query')
      : Number(cursor.decode(query.before));
  }
  const selection = {
    ...query,
    before,
    admin: auth.role === 'admin' && !scope,
  };

  const { events, next, ...scan } = await recentInScope(ctx, selection, view);
  const shown = await listed(ctx.services, auth, events);
  return {
    ...scan,
    events: shown,
    next: cursor.encode(next),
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
 * Waits until a stream takes another event, or closed. Without a pause Node
 * sends nothing, and a long replay would only fill the connection and end it.
 *
 * @param {SseStream} stream - The stream
 * @returns {Promise<void>}
 */
const room = async stream => {
  while (!stream.closed() && !stream.ready()) {
    await sleep(REPLAY_WAIT_MS);
  }
};

/**
 * Sends the stored events after `since`, page by page, as the caller may hear
 * of them.
 *
 * @param {RouteContext} ctx - The route context
 * @param
 * {{ auth: Auth, stream: SseStream, since: number, types: string[] | undefined, filter: EventView['filter'] }}
 * replay - Who asks, the stream, the last event id the client has, the type
 * filter and the caller's scope
 * @returns {Promise<Set<number>>} The ids read
 */
const replayStored = async (ctx, { since, ...replay }) => {
  const { stream } = replay;
  /** @type {Set<number>} */
  const replayed = new Set();
  let after = since;

  for (;;) {
    const { page, shown } = await replayPage(ctx, { ...replay, after });

    for (const { id } of page) {
      replayed.add(id);
    }

    for (const event of shown) {
      if (stream.closed()) {
        return replayed;
      }

      await room(stream);
      stream.send(frame(event));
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
 * @param {{ filter: EventView['filter'], holds: () => Promise<boolean> }}
 * access - What the caller may hear and the check of its access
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

      const shown = await filter(event);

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
  const { filter } = callerFilter(auth, ctx.services, scope);
  const holds = await accessHolds(ctx.services, auth);
  /** @type {number | undefined} */
  let newest;

  // A page that hears of nothing before the daemon restarts then asks for what
  // came after this one. One limited to some projects may not know its id.
  if (since === undefined && !scope && liveCall.getStore()) {
    newest = await ctx.services.eventsLog.maxId();
  }

  const stream = openSse(request, reply, { streams: ctx.streams });

  if (newest !== undefined) {
    stream.send({ id: newest, event: 'start', data: undefined });
  }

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
  const send = liveSender(stream, { filter, holds }, fail);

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
        auth,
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

/**
 * The alerts of a request that the caller may close: whoever operates an
 * alert's project, or every project where it has none, and may read it. An
 * alert repeats only for what it is about, so its repeats are of the same
 * project.
 *
 * @param {RouteContext['services']} services - Events, jobs and projects
 * @param {FastifyRequest} request - Who asks
 * @param {number[]} ids - The alerts named
 * @returns {Promise<number[]>} Those to close
 * @throws {VespiaryError} `E_FORBIDDEN` for any
 * alert out of their reach, and nothing is closed
 */
const closable = async (services, request, ids) => {
  const auth = authOf(request);

  if (!isPerson(auth) || auth.role === 'admin') {
    return ids;
  }

  const reader = await readerOf(services, auth);
  const found = [];

  for (const id of new Set(ids)) {
    const [event] = await services.eventsLog.list({ after: id - 1, limit: 1 });

    if (event?.id !== id || event.type !== 'alert') {
      continue;
    }

    const project = await alertProject(services, event);

    if (project) {
      assertMayIn(auth, 'operate', project);
    } else if (!holdsEverywhere(auth, 'operate')) {
      throw forbidden(
        'Only who operates every project may dismiss an alert of none'
      );
    }

    const readable = await canReadAlert(services, event, reader);

    if (!readable) {
      throw forbidden('Only who may read an alert may dismiss it');
    }

    found.push(id);
  }

  return found;
};

/**
 * Whoever holds a token must not close what tells the owners of it. A repeat
 * closes only with one of its own kind, so the ids named are enough.
 *
 * @param {RouteContext['services']} services - Events
 * @param {Auth} auth - Who asks
 * @param {number[]} ids - The alerts named
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_FORBIDDEN` for a token that names one of the guard
 */
const keepGuardAlerts = async (services, auth, ids) => {
  if (auth.via !== 'token') {
    return;
  }

  for (const id of ids) {
    const [event] = await services.eventsLog.list({ after: id - 1, limit: 1 });

    if (event?.id === id && String(event.data?.kind).startsWith('token.')) {
      throw forbidden(
        'no token can dismiss an alert of the token guard: do it on the dashboard, or with the `vespiary` command on the server'
      );
    }
  }
};

/**
 * Closes alerts, and the earlier repeats of each, for everyone.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ dismissed: number }>} How many alerts were closed
 */
const dismissAlerts = async ({ services }, request) => {
  const body = validate(dismissBody, request.body, 'body');
  await keepGuardAlerts(services, authOf(request), body.ids);
  const ids = await closable(services, request, body.ids);
  if (!ids.length) {
    return { dismissed: 0 };
  }
  const dismissed = await services.eventsLog.dismissAlerts(ids);
  if (dismissed) {
    await audit(services, request, {
      action: 'alert.dismiss',
      data: { ids, dismissed },
    });
  }

  return { dismissed };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'POST',
    url: '/alerts/dismiss',
    preHandler: requireAction('operate'),
    handler: dismissAlerts,
  },
  {
    method: 'GET',
    url: '/events/recent',
    preHandler: requireRead(),
    handler: recentEvents,
  },
  {
    method: 'GET',
    url: '/events',
    config: { sessionProof: 'view' },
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
