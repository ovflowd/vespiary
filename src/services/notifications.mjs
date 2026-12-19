import { z } from 'zod';

import { conflict, notFound } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';

import {
  item,
  fleet,
  accountNotices,
  storeNotices,
  alertNotices,
} from './notification-sources.mjs';
import { readableProjects } from './read-scope.mjs';

/** @import {Person, Services} from './types.d.ts' */
/** @import {Item, Scope} from './notification-sources.mjs' */
const hour = 3600000;
const namespace = 'notifications';
export const notificationQuery = z.strictObject({
  kind: z.string().max(40).optional(),
  severity: z.enum(['info', 'success', 'warning', 'critical']).optional(),
  query: z.string().max(200).optional(),
  actions: z.literal('1').optional(),
  unread: z.literal('1').optional(),
  cursor: z.coerce.number().int().min(0).max(50000).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const deliverySchema = z.strictObject({
  action: z.literal('delivery'),
  kinds: z
    .array(
      z.enum([
        'job',
        'request',
        'approval',
        'security',
        'update',
        'account',
        'node',
        'usage',
        'alert',
        'store',
        'doctor',
      ])
    )
    .max(11),
  channels: z.array(z.enum(['web', 'telegram', 'discord'])).max(3),
  start: z.number().int().min(0).max(23),
  end: z.number().int().min(0).max(23),
});
export const notificationChange = z.discriminatedUnion('action', [
  deliverySchema,
  z.strictObject({ action: z.literal('readAll') }),
  z.strictObject({
    action: z.enum(['mute', 'unmute']),
    kind: deliverySchema.shape.kinds.element,
  }),
  z.strictObject({
    action: z.enum(['read', 'unread', 'dismiss', '1h', '1d']),
    key: z.string().length(32),
  }),
]);

/**
 * Walk source cursors with a hard work limit even if the source keeps growing.
 * @template {{id:string}} T
 * @param {(before?:string)=>Promise<T[]>} fetch - Fetch up to 1000
 * @returns {Promise<T[]>} Rows in source order
 */
const collect = async fetch => {
  const rows = [];
  let before;
  for (let i = 0; i < 10; i += 1) {
    const page = await fetch(before);
    rows.push(...page);
    if (page.length < 1000) {
      break;
    }
    before = page.at(-1)?.id;
  }
  return rows;
};

/**
 * Apply visibility before merging, ordering or counting.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @returns {Promise<Item[]>} Current inbox
 */
const derive = async (s, scope, now) => {
  const { projectIds, personId } = scope;
  const limit = 1000;
  const [approvals, requests, jobs, finished] = await Promise.all([
    collect(before =>
      s.approvals.list({ projectIds, state: 'pending', limit, before })
    ),
    collect(before => s.requests.notices({ personId, before })),
    collect(before => s.jobs.notices({ projectIds, before })),
    s.jobs.notices({ projectIds, finished: true }),
  ]);
  const rows = approvals
    .filter(a => a.expiresAt > now)
    .map(a =>
      item('approval', a.id, [
        a.summary,
        a.kind,
        a.createdAt,
        `/approvals?ref=${encodeURIComponent(a.ref)}`,
        'warning',
        a.ref,
      ])
    );
  for (const r of requests) {
    rows.push(
      item('request', r.id, [
        r.title,
        'Waiting for a reply',
        r.createdAt,
        `/requests/${r.id}`,
      ])
    );
  }
  for (const j of [...jobs, ...finished]) {
    rows.push(
      item('job', j.id + j.state + j.attempts, [
        j.title,
        j.state,
        j.at,
        `/jobs/${j.id}`,
        new Map([
          ['succeeded', 'success'],
          ['failed', 'critical'],
        ]).get(j.state),
      ])
    );
  }
  if (projectIds === null) {
    await fleet(s, now, rows);
    await alertNotices(s, now, rows);
    await accountNotices(s, now, rows);
    await storeNotices(s, scope, now, rows);
  }
  return rows.toSorted((a, b) => b.at - a.at || a.key.localeCompare(b.key));
};

/**
 * Resolve the same personal visibility used by the dashboard.
 * @param {Services} services - Current data
 * @param {Person} person - Current recipient
 * @param {number} now - Clock
 * @param {number} [limit] - Delivery window or all current items for history
 * @returns Scoped inbox
 */
export const inboxOf = async (services, person, now, limit = 500) => {
  const projectIds = await readableProjects(services.projects, person);
  return notifications(
    services,
    {
      owner: `person:${person.id}`,
      projectIds,
      personId: projectIds ? person.id : undefined,
      admin: person.roles.includes('owner'),
    },
    now,
    { cursor: 0, limit }
  );
};

/** @param {Item} row - A currently visible digest entry */
export const digestLine = row =>
  [row.severity, row.title, row.detail].join(' · ');

/**
 * Only retain personal state for keys still present on write. Compare and
 * swap prevents a simultaneous tab from silently undoing another decision.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {z.infer<typeof notificationQuery> & {change?:z.infer<typeof notificationChange>}} page - Window and optional personal action
 * @returns Current page and totals
 */
export const notifications = async (s, scope, now, page) => {
  const { change } = page;
  const rows = await derive(s, scope, now);
  const previous = await s.kv.get(namespace, scope.owner);
  const state = new Map(rows.map(row => [row.key, previous?.[row.key]]));
  const muted = new Set(/** @type {string[]} */ (previous?.muted ?? []));
  const alerts = groupAlerts(rows, state, now);
  await saveChanges(s, scope, now, { state, alerts, muted, previous, change });
  const delivery = await s.kv.get('notification-delivery', scope.owner);
  const visible = rows.filter(
    row => !muted.has(row.kind) && !(state.get(row.key) > now)
  );
  let informational = 0;
  const feed = visible
    .filter(
      row =>
        (row.kind !== 'alert' || alerts.has(row.key)) &&
        (actionable(row) || ++informational <= 50)
    )
    .map(row => {
      const keys = alerts.get(row.key) ?? [row.key];
      return {
        ...row,
        read: keys.every(key => state.get(key) === -1),
        occurrences: keys.length,
      };
    });
  const actions = feed.filter(actionable);
  const items = feed.filter(
    row =>
      (!page.kind || row.kind === page.kind) &&
      (!page.severity || row.severity === page.severity) &&
      (!page.actions || actionable(row)) &&
      (!page.unread || !row.read) &&
      (!page.query ||
        `${row.title} ${row.detail}`
          .toLowerCase()
          .includes(page.query.toLowerCase()))
  );
  const end = page.cursor + page.limit;
  return scrubRecord({
    delivery,
    muted: [...muted],
    unread: feed.filter(row => !row.read).length,
    latestAt: feed[0]?.at,
    count: actions.length,
    critical: actions.filter(row => row.severity === 'critical').length,
    items: items.slice(page.cursor, end),
    next: end < items.length ? end : null,
  });
};

/** @param {Item[]} rows - Scoped notices
 * @param {Map<string,number>} state - Read and snooze decisions
 * @param {number} now - Clock
 * @returns Alert keys by newest visible occurrence */
const groupAlerts = (rows, state, now) => {
  /** @type {Map<string,string[]>} */
  const groups = new Map();
  for (const row of rows) {
    if (row.kind === 'alert' && (state.get(row.key) ?? 0) <= now) {
      const id = JSON.stringify([row.title, row.detail, row.severity]);
      const keys = groups.get(id) ?? [];
      keys.push(row.key);
      groups.set(id, keys);
    }
  }
  return new Map([...groups.values()].map(keys => [keys[0], keys]));
};
/** @param {Item} row - Current notice */
const actionable = row => ['critical', 'warning'].includes(row.severity);

/** @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {{state:Map<string,number>,alerts:Map<string,string[]>,muted:Set<string>,previous:any,change?:z.infer<typeof notificationChange>}} snapshot - Current personal state */
const saveChanges = async (
  s,
  scope,
  now,
  { state, alerts, muted, previous, change }
) => {
  if (change?.action === 'delivery') {
    await s.kv.set('notification-delivery', scope.owner, change);
  } else if (change) {
    if ('kind' in change) {
      if (change.action === 'mute') {
        muted.add(change.kind);
      } else {
        muted.delete(change.kind);
      }
    } else if (change.action === 'readAll') {
      for (const [key, value] of state) {
        if (!value || value <= now) {
          state.set(key, -1);
        }
      }
    } else {
      if (!state.has(change.key)) {
        throw notFound('Notification no longer available');
      }
      for (const key of alerts.get(change.key) ?? [change.key]) {
        state.set(
          key,
          {
            read: -1,
            unread: 0,
            dismiss: Number.MAX_SAFE_INTEGER,
            '1h': now + hour,
            '1d': now + 24 * hour,
          }[change.action]
        );
      }
    }
    const saved = await s.kv.compareAndSet(namespace, scope.owner, previous, {
      ...Object.fromEntries(state),
      muted: [...muted],
    });
    if (!saved) {
      throw conflict('Notifications changed, refresh and try again');
    }
  }
};
