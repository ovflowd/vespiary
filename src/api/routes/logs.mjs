import { z } from 'zod';

import { hearsEvent, reads } from '#access/feeds.mjs';
import { matchNode } from '#core/node-name.mjs';
import {
  ADMIN_EVENT_TYPES,
  LOG_CATEGORIES,
  LOG_LEVEL_NAMES,
  LOG_LEVELS,
} from '#services/log-levels.mjs';
import { cursorOf } from '#services/logs/cursor.mjs';
import { LOG_PAGE, MAX_LOG_PAGE } from '#services/logs/index.mjs';

import { authOf } from '../auth/caller.mjs';
import { alertView, withoutOthersDms } from '../auth/event-filter.mjs';
import { requireRead } from '../auth/guard.mjs';
import { holdsEverywhere, readerOf } from '../auth/rights.mjs';
import { eventScope } from '../auth/scope/events.mjs';
import { dmKnownBy, visibleProject } from '../auth/scope/visibility.mjs';
import { RECENT_SCAN_PAGES } from '../constants.mjs';
import { continuation } from '../continuation.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryList } from '../query-schemas.mjs';
import { validate } from '../validation.mjs';
import { timeSchema } from './usage.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Clock, VespiaryEvent } from '#core/types.d.ts' */
/** @import { LogEntry, LogQuery } from '#services/types.d.ts' */
/** @import { EventView } from '../auth/scope/events.mjs' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * @typedef {{
 * limit: z.ZodOptional<z.ZodCoercedNumber>,
 * before: z.ZodOptional<z.ZodString>,
 * categories: z.ZodType<typeof LOG_CATEGORIES[number][] | undefined>,
 * minLevel: z.ZodOptional<z.ZodEnum<{ [Level in typeof LOG_LEVEL_NAMES[number]]: Level }>>,
 * node: z.ZodOptional<z.ZodString>,
 * subject: z.ZodOptional<z.ZodString>,
 * project: z.ZodOptional<z.ZodString>,
 * q: z.ZodOptional<z.ZodString>,
 * since: ReturnType<typeof timeSchema>,
 * until: ReturnType<typeof timeSchema>
 * }} LogsQueryShape
 */

/** @typedef {NonNullable<Awaited<ReturnType<typeof logScope>>>} EventScope */

/** @type {EventView} */
const EVERY_EVENT = {
  /**
   * @param {VespiaryEvent} event - Any log entry
   * @returns {Promise<VespiaryEvent>} The same
   */
  filter: async event => event,

  /** Nothing to look up. */
  load: async () => {},
};

/**
 * Define the query for `GET /logs`.
 *
 * @param {Clock} clock - The clock
 * @returns {z.ZodObject<LogsQueryShape>}
 * The schema resolves relative times during validation.
 */
export const logsQuery = clock =>
  z.object({
    limit: z.coerce.number().int().min(1).max(MAX_LOG_PAGE).optional(),
    before: z.string().min(1).max(256).optional(),
    categories: queryList.pipe(z.array(z.enum(LOG_CATEGORIES)).optional()),
    minLevel: z.enum(LOG_LEVEL_NAMES).optional(),
    node: z.string().min(1).max(100).optional(),
    subject: z
      .string()
      .regex(/^[a-z-]+:.+$/, 'subject must be kind:id, as job:j_123')
      .max(200)
      .optional(),
    project: z.string().min(1).max(100).optional(),
    q: z.string().trim().min(1).max(200).optional(),
    since: timeSchema(clock, 'since'),
    until: timeSchema(clock, 'until'),
  });

/**
 * A node's id from its id or name; a node no longer known keeps the
 * reference, as its events outlive it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {string | undefined} ref - The node's id or name
 * @returns {Promise<string | undefined>} Its id
 */
const nodeIdOf = async (ctx, ref) => {
  if (ref === undefined) {
    return undefined;
  }

  const nodes = await ctx.services.nodes.list();

  return matchNode(nodes, ref)?.id ?? ref;
};

/**
 * A log entry as the event the caller's scope judges.
 *
 * @param {LogEntry} entry - An entry of the events table
 * @returns {VespiaryEvent} The event
 */
const asEvent = entry => ({
  id: Number(entry.sourceId),
  at: entry.at,
  type: entry.type,
  nodeId: entry.nodeId ?? '',
  subjectKind: entry.subject?.kind ?? null,
  subjectId: entry.subject?.id ?? null,
  data: entry.data,
});

/**
 * @param {LogEntry} entry - Visible entry
 * @param {LogQuery} query - Requested filters
 * @returns {boolean} Whether the entry belongs to the selected source
 */
const matchesSource = (entry, query) =>
  (!query.nodeId || entry.nodeId === query.nodeId) &&
  (!query.subject ||
    (entry.subject?.kind === query.subject.kind &&
      entry.subject.id === query.subject.id)) &&
  (!query.projectId || entry.data.projectId === query.projectId);

/**
 * Apply user filters only to authorized data. They must never determine
 * how many hidden rows count toward the scan budget.
 *
 * @param {LogEntry} entry - Visible entry
 * @param {LogQuery} query - Requested filters
 * @returns {boolean} Whether the entry matches
 */
const matches = (entry, query) => {
  const text = query.q?.toLowerCase();
  return (
    (!query.categories?.length || query.categories.includes(entry.category)) &&
    (query.minLevel === undefined || entry.severity >= query.minLevel) &&
    matchesSource(entry, query) &&
    (query.since === undefined || entry.at >= query.since) &&
    (query.until === undefined || entry.at <= query.until) &&
    (!text ||
      entry.type.toLowerCase().includes(text) ||
      JSON.stringify(entry.data).toLowerCase().includes(text))
  );
};

/**
 * The entries a caller limited to some projects may read: it reads further
 * back, a page at a time, for those the others hid, up to
 * `RECENT_SCAN_PAGES` pages, and hands back where it stopped.
 *
 * @param {RouteContext} ctx - The route context
 * @param {LogQuery} query - The filters, the page size and its cursor
 * @param {{ scope: EventScope, auth: Auth }} caller - What the caller may
 * hear of an event, and who asks
 * @returns {Promise<{ entries: LogEntry[], next: string | null, exhausted?:false, scanned?:number }>} The page
 */
const listInScope = async (ctx, query, { scope, auth }) => {
  /** @type {LogEntry[]} */
  const kept = [];
  const limit = query.limit ?? LOG_PAGE;
  let before = query.before;

  for (let page = 0; page < RECENT_SCAN_PAGES; page++) {
    const result = await ctx.services.logs.list({
      includeAudit: query.includeAudit,
      excludeTypes: query.excludeTypes,
      hideChats: query.hideChats,
      before,
      limit: MAX_LOG_PAGE,
    });

    const events = result.entries.map(asEvent);

    await scope.load(events);

    for (const [index, entry] of result.entries.entries()) {
      // The audit log is let in as a whole (`includeAudit`); each event needs
      // the read of what it is about.
      const heard =
        entry.source === 'audit' || hearsEvent(auth, String(entry.type));
      let shown = null;

      if (heard) {
        shown = await scope.filter(events[index]);
      }

      if (shown) {
        const visible = { ...entry, data: shown.data };
        if (matches(visible, query)) {
          kept.push(visible);
        }
      }

      if (kept.length === limit) {
        return { entries: kept, next: cursorOf(entry) };
      }
    }

    if (!result.next) {
      return { entries: kept, next: null };
    }

    before = result.next;
  }

  return {
    entries: kept,
    next: before ?? null,
    exhausted: false,
    scanned: RECENT_SCAN_PAGES * MAX_LOG_PAGE,
  };
};

/**
 * @param {RouteContext} ctx - Daemon
 * @param {Auth} auth - Current caller
 * @returns {Promise<{ projects: readonly string[] | undefined } & EventView | null>}
 * Log visibility, with alert headlines hidden from restricted readers and
 * private chat requests from those who may not know of them.
 */
const logScope = async (ctx, auth) => {
  const scope = await grantScope(ctx, auth);

  if (dmKnownBy(auth) === undefined) {
    return scope;
  }

  return {
    projects: scope?.projects,
    ...withoutOthersDms(auth, ctx.services, scope ?? EVERY_EVENT),
  };
};

/**
 * @param {RouteContext} ctx - Daemon
 * @param {Auth} auth - Current caller
 * @returns {Promise<{ projects: readonly string[] | undefined } & EventView | null>}
 * What the caller's grants let it read, or null for everything.
 */
const grantScope = async (ctx, auth) => {
  const scope = await eventScope(ctx.services, auth);
  if (!auth.personId) {
    return scope;
  }
  const person = await readerOf(ctx.services, auth);
  if (person.roles.includes('owner')) {
    return scope;
  }
  const alerts = alertView(ctx.services, async () => person);
  return {
    projects: scope?.projects,
    /**
     * @param {VespiaryEvent} event - Current log entry
     * @returns {Promise<VespiaryEvent | null>}
     * A visible event, or null when it must be withheld.
     */
    async filter(event) {
      if (event.type === 'alert') {
        return alerts.filter(event);
      }
      return scope ? scope.filter(event) : event;
    },

    /**
     * @param {VespiaryEvent[]} events - A page of the log
     * @returns {Promise<void>}
     */
    async load(events) {
      await alerts.load(events);
      await scope?.load(events.filter(({ type }) => type !== 'alert'));
    },
  };
};

/**
 * One page of the log, newest first: events, and for who manages every
 * project the audit log.
 * A caller limited to some projects reads only the events about them
 * (`eventScope`).
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ entries: LogEntry[], next: string | null, exhausted?:false, scanned?:number }>} The page
 */
const listLogs = async (ctx, request) => {
  const query = validate(logsQuery(ctx.clock), request.query, 'query');
  const auth = authOf(request);
  let projectId;

  if (query.project) {
    const project = await visibleProject(ctx.services, auth, query.project);

    projectId = project.id;
  }

  const nodeId = await nodeIdOf(ctx, query.node);
  const [kind, ...id] = query.subject?.split(':') ?? [];
  /** @type {LogQuery} */
  const filters = {
    limit: query.limit,
    categories: query.categories,
    minLevel: query.minLevel ? LOG_LEVELS[query.minLevel] : undefined,
    nodeId,
    subject: kind ? { kind, id: id.join(':') } : undefined,
    projectId,
    q: query.q,
    since: query.since,
    until: query.until,
    includeAudit:
      auth.role === 'admin' ||
      (holdsEverywhere(auth, 'manage') && reads(auth, 'audit:read')),
    hideChats: auth.role !== 'admin',
    excludeTypes: [
      'notification.read',
      'webchat.message',
      ...(auth.role === 'admin' ? [] : ADMIN_EVENT_TYPES),
    ],
  };
  const narrowed = await logScope(ctx, auth);
  // A narrowed token reads through a scope too, which leaves entries out.
  const scope =
    narrowed ?? (auth.boxes ? { projects: undefined, ...EVERY_EVENT } : null);

  // Relative durations resolve against a different clock on each request.
  const raw = /** @type {{since?:string, until?:string}} */ (request.query);
  const cursor = continuation(ctx.clock, auth, narrowed?.projects, {
    logs: {
      ...filters,
      limit: undefined,
      since: raw.since,
      until: raw.until,
    },
  });
  filters.before = query.before ? cursor.decode(query.before) : undefined;
  const page = await (scope
    ? listInScope(ctx, filters, { scope, auth })
    : ctx.services.logs.list(filters));
  return { ...page, next: cursor.encode(page.next) };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/logs',
    preHandler: requireRead(),
    handler: listLogs,
  },
];

/**
 * The log: events and the audit log as one list.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerLogRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
