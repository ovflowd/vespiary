/** @import {Item} from './notification-sources.mjs' */

/** @typedef {Map<string, {row:Item, unread:boolean}[]>} OccurrenceGroups */

/**
 * Find unread occurrences behind a page of grouped inbox entries.
 * @param {{key:string}[]} items - Visible group headlines
 * @param {OccurrenceGroups} groups - Occurrences with their own read states
 * @returns {Item[]} Unread occurrences in inbox order
 */
export const unreadOccurrences = (items, groups) =>
  items.flatMap(({ key }) =>
    (groups.get(key) ?? []).flatMap(({ row, unread }) => (unread ? [row] : []))
  );

const hour = 3600000;
const day = 24 * hour;
const limit = 50;
const actions = new Set([
  'approval',
  'request',
  'security',
  'terms',
  'ci',
  'account',
  'node',
  'store',
  'doctor',
]);

/**
 * @param {Item} row - Current notice
 * @returns {boolean} Whether the notice asks for a reaction.
 */
const actionable = row =>
  ['critical', 'error'].includes(row.severity) ||
  actions.has(row.kind) ||
  (row.kind === 'job' && row.severity !== 'info') ||
  (row.kind === 'alert' && row.severity === 'critical');

/**
 * Archive old activity before personal decisions so dismissing a group can't
 * uncover a backlog. Keep the underlying job and chat history intact.
 * @param {Item[]} rows - Scoped, newest first
 * @param {number} now - Snapshot time
 * @param {ReadonlySet<string>} [keep] - Notices retained for a digest
 * @returns {Item[]} The rows without old or surplus activity.
 */
export const retained = (rows, now, keep) => {
  let activity = 0;
  return rows.filter(
    row =>
      keep?.has(row.key) ||
      row.kind !== 'activity' ||
      (row.at > now - 7 * day && ++activity <= limit)
  );
};

/**
 * A snooze that expires after the activity ages out of unread should not
 * make it new again. Keep explicit read and unread overrides.
 * @param {Item} row - Current notice
 * @param {number | undefined} saved - Personal override
 * @param {number} now - Snapshot time
 * @param {boolean} [pending] - Whether the item was unread when queued for delivery
 * @returns {number | undefined} The effective override; -1 means read.
 */
export const readState = (row, saved, now, pending) => {
  if (saved !== undefined && (saved <= 0 || saved > now)) {
    return saved;
  }
  if (
    !actionable(row) &&
    (row.initiallyRead || (!pending && row.at <= now - day))
  ) {
    return -1;
  }
  return undefined;
};

/** Kinds whose plural is not theirs with an s. */
const plurals = new Map([
  ['activity', 'updates'],
  ['ci', 'CI failures'],
  ['security', 'security alerts'],
  ['store', 'store problems'],
]);

/** @param {Item[]} rows - Visible occurrences, newest first
 * @param {number} now - Snapshot time
 * @returns {string} Group caption with the time range only when it applies */
const caption = (rows, now) => {
  const [row] = rows;
  if (row.kind === 'update') {
    // Their time is that of the last check, not of the release.
    return `${rows.length} updates available`;
  }
  let label =
    row.activity === 'progress'
      ? 'progress reports'
      : (plurals.get(row.kind) ?? `${row.kind}s`);
  if (row.kind === 'alert') {
    label = `alerts · ${row.title}`;
  }
  if (row.activity === 'finished') {
    label = 'jobs finished';
  }
  const oldest = rows.at(-1)?.at ?? now;
  let period = '';
  if (oldest > now - hour) {
    period = ' in the last hour';
  } else if (oldest > now - day) {
    period = ' in the last day';
  }
  return `${rows.length} ${label}${period}`;
};

/**
 * Collapse before paging. The newest visible occurrence is the handle for
 * read, snooze and dismiss, while each member keeps its own personal state.
 * @param {Item[]} rows - Scoped, newest first
 * @param {Map<string,number|undefined>} state - Read and snooze decisions
 * @param {number} now - Snapshot time
 * @param {boolean} groupAdvisories - Collapse security advisories for display
 * @returns {Map<string, Item[]>} Each group under the key of its newest notice.
 */
export const groupNotices = (rows, state, now, groupAdvisories = true) => {
  /** @type {Map<string,Item[]>} */
  const groups = new Map();
  for (const row of rows) {
    if ((state.get(row.key) ?? 0) > now) {
      continue;
    }
    let id = row.key;
    if (row.sourceNode && groupAdvisories) {
      id = JSON.stringify([row.kind, row.sourceNode.id, row.severity]);
    } else if (row.failure) {
      id = JSON.stringify([row.kind, row.projectId, row.failure.series]);
    } else if (!actionable(row) && row.kind !== 'job') {
      id = JSON.stringify([
        row.kind,
        row.activity,
        row.severity,
        new Date(row.at).toDateString(),
      ]);
    } else if (row.kind === 'alert') {
      id = JSON.stringify([
        row.title,
        row.detail,
        row.severity,
        row.path,
        row.projectId,
      ]);
    }
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return new Map([...groups.values()].map(group => [group[0].key, group]));
};

/**
 * @param {Item} row - Current notice
 * @returns {number} A rank, higher for more urgent notices.
 */
const priority = row =>
  (row.severity === 'critical' ? 3 : 0) +
  (row.severity === 'error' ? 2 : 0) +
  Number(actionable(row));

/**
 * A newer, milder notice about the same work must not hide an unread failure
 * from people who are only told about critical ones.
 * @param {Item[]} group - Notices of one piece of work, newest first
 * @param {Map<string,number|undefined>} state - Read decisions
 * @returns {string} The most urgent severity among the group's unread and
 * newest notices.
 */
const worst = (group, state) =>
  group
    .filter(row => row === group[0] || state.get(row.key) !== -1)
    .toSorted((a, b) => priority(b) - priority(a))[0].severity;

/**
 * Rebuild after a personal change so hidden rows cannot stay in a group.
 * @param {Item[]} rows - Current sources
 * @param {{state:Map<string,number|undefined>,muted:Set<string>,now:number,groupAdvisories?:boolean,keep?:ReadonlySet<string>,occurrenceGroups?:OccurrenceGroups}} options - Personal decisions, display grouping and optional visible occurrences for delivery
 * @returns {(Omit<Item, 'sourceNode' | 'failure'> & { actionable: boolean,
 * read: boolean, occurrences: number, summary: string | undefined, history:
 * Pick<Item, 'key' | 'title' | 'detail' | 'path' | 'at'>[] | undefined })[]}
 * One row per group, most urgent first.
 */
export const feedOf = (
  rows,
  { state, muted, now, groupAdvisories, keep, occurrenceGroups }
) => {
  const groups = groupNotices(rows, state, now, groupAdvisories);
  let informational = 0;
  return [...groups.values()]
    .map(group =>
      group[0].failure
        ? [{ ...group[0], severity: worst(group, state) }, ...group.slice(1)]
        : group
    )
    .toSorted(([a], [b]) => priority(b) - priority(a) || b.at - a.at)
    .filter(
      ([row, ...earlier]) =>
        row.review ||
        (!muted.has(row.kind) &&
          (actionable(row) ||
            keep?.has(row.key) ||
            earlier.some(entry => keep?.has(entry.key)) ||
            ++informational <= limit))
    )
    .map(group => {
      const [{ sourceNode, failure, ...row }, ...earlier] = group;
      occurrenceGroups?.set(
        row.key,
        (groups.get(row.key) ?? []).map(entry => ({
          row: entry,
          unread: state.get(entry.key) !== -1,
        }))
      );
      const expand = earlier.length > 0;
      const summary = sourceNode
        ? `${group.length} security alerts on ${sourceNode.name}`
        : caption(group, now);
      return {
        ...row,
        actionable: actionable(row),
        read: group.every(entry => state.get(entry.key) === -1),
        occurrences: failure
          ? group.reduce(
              (count, entry) => count + (entry.failure?.count ?? 1),
              0
            )
          : group.length,
        summary: expand ? summary : undefined,
        history: expand
          ? earlier.map(({ key, title, detail, path, at }) => ({
              key,
              title,
              detail,
              path,
              at,
            }))
          : undefined,
      };
    });
};
