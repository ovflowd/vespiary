import { z } from 'zod';

import { conflict, notFound } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';

import {
  item,
  fleet,
  accountNotices,
  storeNotices,
  alertNotices,
  termsNotices,
} from './notification-sources.mjs';
/** @import {Services} from './types.d.ts' */
/** @import {Item, Scope} from './notification-sources.mjs' */
const hour = 3600000;
const namespace = 'notifications';
export const notificationQuery = z.strictObject({
  cursor: z.coerce.number().int().min(0).max(50000).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const deliverySchema = z.strictObject({
  action: z.literal('delivery'),
  kinds: z
    .array(
      z.enum([
        'ci',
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
        'terms',
      ])
    )
    .max(13),
  channels: z.array(z.enum(['web', 'telegram', 'discord'])).max(3),
  start: z.number().int().min(0).max(23),
  end: z.number().int().min(0).max(23),
});
export const notificationChange = z.discriminatedUnion('action', [
  deliverySchema,
  z.strictObject({ action: z.literal('readAll') }),
  z.strictObject({
    action: z.enum(['read', 'dismiss', '1h', '1d']),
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
          ['succeeded', 'info'],
          ['failed', 'critical'],
        ]).get(j.state),
      ])
    );
  }
  await ciNotices(s, projectIds, rows);
  if (projectIds === null) {
    if (scope.admin && scope.mayReview !== false) {
      await termsNotices(s, now, rows);
    }
    await fleet(s, now, rows);
    await alertNotices(s, now, rows);
    await accountNotices(s, now, rows);
    await storeNotices(s, scope, now, rows);
  }
  return rows.toSorted((a, b) => b.at - a.at || a.key.localeCompare(b.key));
};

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
  // Personal actions, including readAll, cannot resolve a required review.
  const state = new Map(
    rows.filter(row => !row.review).map(row => [row.key, previous?.[row.key]])
  );
  if (change?.action === 'delivery') {
    await s.kv.set('notification-delivery', scope.owner, change);
  } else if (change) {
    applyChange(state, rows, change, now);
    const saved = await s.kv.compareAndSet(
      namespace,
      scope.owner,
      previous,
      Object.fromEntries(state)
    );
    if (!saved) {
      throw conflict('Notifications changed, refresh and try again');
    }
  }
  const delivery = await s.kv.get('notification-delivery', scope.owner);
  const visible = rows.filter(row => !(state.get(row.key) > now));
  const actions = visible.filter(row => row.severity !== 'info');
  const info = visible.filter(row => row.severity === 'info').slice(0, 50);
  const items = [...actions, ...info];
  const end = page.cursor + page.limit;
  return scrubRecord({
    delivery,
    reviews: rows.flatMap(row =>
      row.review ? [{ ...row.review, key: row.key }] : []
    ),
    count: actions.length,
    critical: actions.filter(row => row.severity === 'critical').length,
    items: items
      .slice(page.cursor, end)
      .map(row => ({ ...row, read: state.get(row.key) === -1 })),
    next: end < items.length ? end : null,
  });
};

/** @param {Map<string,number>} state - Read and snooze decisions
 * @param {Item[]} rows - Current inbox
 * @param {Exclude<z.infer<typeof notificationChange>,{action:'delivery'}>} change - Personal action
 * @param {number} now - Snapshot time
 */
const applyChange = (state, rows, change, now) => {
  if (change.action === 'readAll') {
    for (const [key, value] of state) {
      if (!value || value <= now) {
        state.set(key, -1);
      }
    }
  } else {
    if (!rows.some(row => row.key === change.key)) {
      throw notFound('Notification no longer available');
    }
    if (state.has(change.key)) {
      state.set(
        change.key,
        {
          read: -1,
          dismiss: Number.MAX_SAFE_INTEGER,
          '1h': now + hour,
          '1d': now + 24 * hour,
        }[change.action]
      );
    }
  }
};

/** @param {Services} s - Live sources
 * @param {string[]|null} projectIds - Read scope
 * @param {Item[]} rows - Inbox */
async function ciNotices(s, projectIds, rows) {
  const incidents = await s.ci.red(projectIds, true);
  for (const incident of incidents) {
    const { project, name, branch, since, sha, at, url, detail } = incident;
    const notice = item('ci', project + sha, [
      `CI red on ${branch} since ${since.slice(0, 12)}: ${detail}`,
      name,
      at,
      `/projects?ci=${encodeURIComponent(project)}`,
      'critical',
    ]);
    notice.ci = { project, name, sha, url };
    rows.push(notice);
  }
}
