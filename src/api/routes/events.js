import { z } from "zod";

import { requireRead } from "../auth/guard.js";
import { queryList, validate } from "../helpers.js";
import { openSse } from "../sse.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */
/** @import { VespiaryEvent } from '../../core/events.js' */

const REPLAY_PAGE = 500;

const querySchema = z.object({
  since: z.coerce.number().int().min(0).optional(),
  types: queryList,
});

const recentQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  types: queryList,
});

/**
 * @param {VespiaryEvent} event
 * @param {string[] | undefined} types  exact types or prefixes ending in `.` / `.*`
 */
function matches(event, types) {
  if (!types?.length) return true;
  return types.some((type) =>
    type.endsWith(".") || type.endsWith(".*") ? event.type.startsWith(type.replace(/\*$/, "")) : event.type === type,
  );
}

/** @param {VespiaryEvent} event */
const frame = (event) => ({
  id: event.id,
  event: event.type,
  data: {
    id: event.id,
    at: event.at,
    type: event.type,
    nodeId: event.nodeId,
    subject: event.subjectKind ? { kind: event.subjectKind, id: event.subjectId } : null,
    data: event.data,
  },
});

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerEventRoutes(app, ctx) {
  const { services, events, streams } = ctx;

  // The newest events (exact types), newest first, in the shape the stream sends: the dashboard seeds its activity
  // feed with them, since the stream itself only replays from a known id.
  app.get("/events/recent", { preHandler: requireRead() }, async (request) => {
    const query = validate(recentQuery, request.query, "query");
    const recent = await services.eventsLog.recent(query);
    return { events: recent.map((event) => frame(event).data) };
  });

  // Replays from the events table after `since` (or Last-Event-ID), then streams live. Live events that arrive while
  // the replay runs are buffered and flushed afterwards, so nothing falls in the gap.
  app.get("/events", { preHandler: requireRead() }, async (request, reply) => {
    const query = validate(querySchema, request.query, "query");
    const lastEventId = Number(request.headers["last-event-id"]);
    const since = query.since ?? (Number.isInteger(lastEventId) && lastEventId >= 0 ? lastEventId : undefined);
    const stream = openSse(request, reply, { streams });

    /** @type {VespiaryEvent[] | null} */
    let buffer = [];
    const unsubscribe = events.on("*", (event) => {
      if (buffer) buffer.push(event);
      else if (matches(event, query.types)) stream.send(frame(event));
    });
    stream.onClose(unsubscribe);

    /** @type {Set<number>} */
    const replayed = new Set();
    const replay = async () => {
      if (since !== undefined) {
        let after = since;
        for (;;) {
          const page = await services.eventsLog.list({ after, limit: REPLAY_PAGE, types: query.types });
          for (const event of page) {
            if (stream.closed()) return;
            replayed.add(event.id);
            stream.send(frame(event));
          }
          if (page.length < REPLAY_PAGE) break;
          after = /** @type {VespiaryEvent} */ (page.at(-1)).id;
        }
      }
    };
    try {
      await replay();
    } catch (error) {
      request.log.warn({ err: error }, "event replay failed");
      stream.close();
      return;
    }
    const pending = buffer;
    buffer = null;
    for (const event of pending) {
      if ((since !== undefined && event.id <= since) || replayed.has(event.id)) continue;
      if (matches(event, query.types)) stream.send(frame(event));
    }
  });
}
