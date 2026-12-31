import { createHash, hash } from 'node:crypto';

import { z } from 'zod';

import { can } from '#access/index.mjs';
import { PLATFORMS } from '#config/constants.mjs';
import { NOTIFICATION_TEXT_LIMIT } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { scrubRecord } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';

import { keepActors } from './logs/redaction.mjs';
import { readState, groupNotices, feedOf } from './notification-groups.mjs';
import { derive } from './notification-inbox.mjs';
import { readableProjects } from './read-scope.mjs';

/** @import {Person, Services} from './types.d.ts' */
/** @import {OccurrenceGroups} from './notification-groups.mjs' */
/** @import {Item, Scope} from './notification-sources.mjs' */
const hour = 3600000;
const namespace = 'notifications';
export const DIGEST_PENDING = 'notification-pending';
export const DIGEST_SENT = 'notification-sent';
export const notificationQuery = z.strictObject({
  kind: z.string().max(40).optional(),
  severity: z
    .enum(['info', 'success', 'warning', 'error', 'critical'])
    .optional(),
  query: z.string().max(200).optional(),
  actions: z.literal('1').optional(),
  unread: z.literal('1').optional(),
  cursor: z.coerce.number().int().min(0).max(50000).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const kinds = z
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
      'activity',
      'terms',
      'ci',
      'alert',
      'store',
      'doctor',
    ])
  )
  .max(14);
export const deliveryPlatforms = /** @type {const} */ (['web', ...PLATFORMS]);
const channels = z
  .array(z.enum(deliveryPlatforms))
  .max(deliveryPlatforms.length);
const subscription = z.strictObject({
  kinds,
  onlyCritical: kinds.optional(),
  intervalMinutes: z
    .union([z.literal(0), z.literal(15), z.literal(60), z.literal(1440)])
    .optional(),
});
export const deliverySchema = z.strictObject({
  action: z.literal('delivery'),
  kinds,
  channels,
  byChannel: z.partialRecord(channels.element, subscription).optional(),
  onlyCritical: kinds.optional(),
  allowCritical: z.boolean().optional(),
  startMinute: z.number().int().min(0).max(59).optional(),
  endMinute: z.number().int().min(0).max(59).optional(),
  start: z.number().int().min(0).max(23),
  end: z.number().int().min(0).max(23),
});
const inboxChange = z.discriminatedUnion('action', [
  deliverySchema
    .partial({ kinds: true, channels: true, start: true, end: true })
    .extend({ revision: z.string().length(64).optional() }),
  z.strictObject({ action: z.literal('readAll') }),
  z.strictObject({
    action: z.literal('readSelected'),
    keys: z.array(z.string().length(32)).min(1).max(1000),
    read: z.boolean(),
  }),
  z.strictObject({
    action: z.enum(['mute', 'unmute']),
    kind: deliverySchema.shape.kinds.element,
  }),
  z.strictObject({
    action: z.enum(['read', 'unread', 'dismiss', '1h', '1d']),
    key: z.string().length(32),
  }),
]);

export const notificationChange = z.discriminatedUnion('action', [
  ...inboxChange.options,
  z.strictObject({ action: z.literal('test'), channel: channels.element }),
]);

/** Keep the personal storage key out of the cluster event log.
 * @param {string} owner - Inbox key
 * @returns {string} A stable SHA-256 digest in hexadecimal.
 */
export const inboxRecipient = owner =>
  createHash('sha256').update(owner).digest('hex');

/**
 * Resolve the same personal visibility used by the dashboard.
 * @param {Services} services - Current data
 * @param {Person} person - Current recipient
 * @param {number} now - Clock
 * @param {{limit?:number,keep?:ReadonlySet<string>,pending?:Record<string,number>,occurrenceGroups?:OccurrenceGroups}} [options] - Window, retained digest keys and optional visible occurrences
 * @returns {Promise<Awaited<ReturnType<typeof notifications>> & {
 * projectIds: string[] | null
 * }>} Scoped inbox
 */
export const inboxOf = async (
  services,
  person,
  now,
  { limit = 500, keep, pending, occurrenceGroups } = {}
) => {
  const projectIds = await readableProjects(services.projects, person);
  const inbox = await notifications(
    services,
    {
      person,
      recipientId: person.id,
      owner: `person:${person.id}`,
      projectIds,
      personId: projectIds ? person.id : undefined,
      admin: can(person, 'settings.edit'),
    },
    now,
    {
      cursor: 0,
      limit,
      groupAdvisories: false,
      keep,
      pending,
      occurrenceGroups,
    }
  );
  return { ...inbox, projectIds };
};

/** An entry on one line, so that no title can add one that reads as Vespiary's.
 * Its own lines about the change of a landing follow. What the orchestrator
 * wrote about one stays out, since chat apps make a link of any address.
 * @param {Item} row - A currently visible digest entry
 * @returns {string} The entry as digest text.
 */
export const digestLine = ({
  severity,
  title,
  detail,
  digest = title,
  change = [],
}) =>
  [
    [severity, digest, detail]
      .join(' · ')
      .replaceAll(/[\s\p{Cc}\p{Z}]+/gu, ' '),
    ...change,
  ].join('\n');

/**
 * Include only keys carried in this batch. Clip a single long item so it
 * cannot strand that item's delivery or everyone further down the sweep.
 * @param {ReturnType<typeof digestLine>[]} lines - Eligible lines in order
 * @param {number} [limit] - Destination text budget
 * @param {(text:string) => boolean} [fits] - Whether transport formatting carries the full batch
 * @returns {{text: string, count: number}} The count includes a clipped first item.
 */
export const digestBatch = (
  lines,
  limit = NOTIFICATION_TEXT_LIMIT,
  fits = () => true
) => {
  let text = '';
  let count = 0;
  for (const line of lines) {
    if (count && text.length + line.length + 1 > limit) {
      break;
    }
    text = count ? `${text}\n${line}` : cutText(line, limit);
    count += 1;
  }
  while (count > 1 && !fits(text)) {
    count -= 1;
    text = text.slice(0, -(lines[count].length + 1));
  }
  return { text, count };
};

/**
 * Keep dismissals when a source temporarily drops out of the inbox.
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {z.infer<typeof notificationQuery> & {change?:z.infer<typeof inboxChange>,groupAdvisories?:boolean,keep?:ReadonlySet<string>,pending?:Record<string,number>,occurrenceGroups?:OccurrenceGroups}} page - Window and optional personal action or delivery data
 * @returns {Promise<{ delivery: z.infer<typeof deliverySchema> | undefined,
 * deliveryRevision: string, reviews: any[], activityUnread: boolean, muted:
 * string[], unread: number, latestAt: number | undefined, count: number,
 * critical: number, next: number | null, items: ReturnType<typeof feedOf> }>}
 * The counts and the requested page of the inbox.
 */
export const notifications = async (s, scope, now, page) => {
  const { change } = page;
  const { rows, state, muted, previous, keep } = await inboxState(
    s,
    scope,
    now,
    page
  );
  if (
    change &&
    !('key' in change && rows.some(row => row.review && row.key === change.key))
  ) {
    const groups = groupNotices(rows, state, now);
    await saveChanges(s, scope, now, {
      state,
      groups,
      muted,
      previous,
      change,
    });
  }
  const delivery = await s.kv.get('notification-delivery', scope.owner);
  const feed = feedOf(rows, {
    state,
    muted,
    now,
    groupAdvisories: page.groupAdvisories,
    keep,
    occurrenceGroups: page.occurrenceGroups,
  });
  const actions = feed.filter(row => row.actionable && !row.read);
  const query = page.query?.toLowerCase();
  /**
   * @param {{title:string,detail:string}} row - Searchable occurrence
   * @returns {boolean} Whether the row contains the search text.
   */
  const matches = row =>
    !query || `${row.title} ${row.detail}`.toLowerCase().includes(query);
  const items = (page.actions ? actions : feed).filter(
    row =>
      (!page.kind || row.kind === page.kind) &&
      (!page.severity || row.severity === page.severity) &&
      (!page.unread || !row.read) &&
      (matches(row) || row.history?.some(matches))
  );
  const end = page.cursor + page.limit;
  return {
    delivery: deliverySchema.safeParse(delivery).data,
    deliveryRevision: deliveryRevision(delivery),
    reviews: rows.flatMap(row =>
      row.review ? [scrubRecord({ ...row.review, key: row.key })] : []
    ),
    activityUnread: feed.some(row => !row.actionable && !row.read),
    muted: [...muted],
    unread: feed.filter(row => !row.read).length,
    latestAt: feed[0]?.at,
    count: actions.length,
    critical: actions.filter(row => row.severity === 'critical').length,
    next: end < items.length ? end : null,
    items: items
      .slice(page.cursor, end)
      .map(row => keepActors(scrubRecord(row), row)),
  };
};

/**
 * @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {{keep?:ReadonlySet<string>,pending?:Record<string,number>,change?:z.infer<typeof inboxChange>}} page - Query or mutation
 * @returns {Promise<{rows:Item[],state:Map<string,number|undefined>,muted:Set<string>,previous:any,keep:ReadonlySet<string>|undefined}>} Read and retention state
 */
const inboxState = async (s, scope, now, page) => {
  let { keep, pending } = page;
  if (!keep && !pending && page.change && page.change.action !== 'delivery') {
    pending = await pendingNotices(s, scope.owner);
  }
  if (pending) {
    keep = new Set([...(keep ?? []), ...Object.keys(pending)]);
  }
  const rows = await derive(s, scope, now, { keep, pending });
  const previous = await s.kv.get(namespace, scope.owner);
  const state = new Map(
    rows
      .filter(row => !row.review)
      .map(row => [
        row.key,
        readState(row, previous?.[row.key], now, keep?.has(row.key)),
      ])
  );
  const muted = new Set(/** @type {string[]} */ (previous?.muted ?? []));
  return { rows, state, muted, previous, keep };
};

/**
 * Include queued notices in read and dismiss operations even after they age
 * out of the visible inbox.
 * @param {Services} services - Current data
 * @param {string} owner - Inbox key
 * @returns {Promise<Record<string,number>>} Queued notice timestamps
 */
const pendingNotices = async (services, owner) => {
  const batches = await Promise.all(
    deliveryPlatforms.map(channel =>
      services.kv.get(DIGEST_PENDING, `${owner}:${channel}`)
    )
  );
  return Object.assign({}, ...batches);
};

/**
 * Bind an open form to the exact preferences it loaded, including first use.
 * @param {unknown} value - Stored preferences
 * @returns {string} A digest that changes with the preferences.
 */
const deliveryRevision = value => hash('sha256', JSON.stringify(value ?? null));

/**
 * @param {Services} s - Live services
 * @param {string} owner - Recipient
 * @param {Partial<z.infer<typeof deliverySchema>> & {revision?:string}} change - Submitted preferences
 */
const saveDelivery = async (s, owner, { revision, ...value }) => {
  const key = 'notification-delivery';
  const stored = await s.kv.get(key, owner);
  if (revision === undefined || deliveryRevision(stored) === revision) {
    const next = deliverySchema.parse({
      kinds: [],
      channels: [],
      start: 0,
      end: 0,
      ...stored,
      ...value,
    });
    const saved = await s.kv.compareAndSet(key, owner, stored, next);
    if (saved) {
      return;
    }
  }
  throw conflict(
    'Delivery settings changed. Reopen them to see the latest values.'
  );
};

/** @param {Services} s - Live sources
 * @param {Scope} scope - Caller
 * @param {number} now - Clock
 * @param {{state:Map<string,number|undefined>,groups:Map<string,Item[]>,muted:Set<string>,previous:any,change?:z.infer<typeof inboxChange>}} snapshot - Current personal state */
const saveChanges = async (
  s,
  scope,
  now,
  { state, groups, muted, previous, change }
) => {
  if (change?.action === 'delivery') {
    await saveDelivery(s, scope.owner, change);
  } else if (change) {
    if ('kind' in change) {
      if (change.action === 'mute') {
        muted.add(change.kind);
      } else {
        muted.delete(change.kind);
      }
    } else {
      updateReadState(state, groups, change, now);
    }
    await s.kv.transaction(async () => {
      const saved = await s.kv.compareAndSet(namespace, scope.owner, previous, {
        ...Object.fromEntries(
          Object.entries(previous ?? {}).filter(
            ([, value]) => value === Number.MAX_SAFE_INTEGER
          )
        ),
        ...Object.fromEntries(state),
        muted: [...muted],
      });
      if (!saved) {
        throw conflict('Notifications changed, refresh and try again');
      }
      if (
        ['read', 'unread', 'readAll', 'readSelected'].includes(change.action)
      ) {
        await s.eventsLog.append('notification.read', {
          data: { recipient: inboxRecipient(scope.owner) },
        });
      }
    });
  }
};

/** @param {Map<string,number|undefined>} state - Personal state
 * @param {Map<string,Item[]>} groups - Grouped notices
 * @param {Exclude<z.infer<typeof inboxChange>,{kind:string}|{action:'delivery'}>} change - Notice operation
 * @param {number} now - Clock */
function updateReadState(state, groups, change, now) {
  if (change.action === 'readSelected') {
    for (const id of change.keys) {
      const group = groups.get(id);
      if (!state.has(id) || !group) {
        throw notFound('Notification no longer available');
      }
      for (const { key } of group) {
        state.set(key, change.read ? -1 : 0);
      }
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
    for (const { key } of groups.get(change.key) ?? [change]) {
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
}
