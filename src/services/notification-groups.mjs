/** @import {Item} from './notification-sources.mjs' */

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

/** @param {Item} row - Current notice */
const actionable = row =>
  actions.has(row.kind) ||
  (row.kind === 'job' && row.severity !== 'info') ||
  (row.kind === 'alert' && row.severity === 'critical');

/**
 * Archive old activity before personal decisions so dismissing a group can't
 * uncover a backlog. Keep the underlying job and chat history intact.
 * @param {Item[]} rows - Scoped, newest first
 * @param {number} now - Snapshot time
 */
export const retained = (rows, now) => {
  let activity = 0;
  return rows.filter(
    row =>
      row.kind !== 'activity' || (row.at > now - 7 * day && ++activity <= limit)
  );
};

/**
 * A snooze that expires after the activity ages out of unread should not
 * make it new again. Keep explicit read and unread overrides.
 * @param {Item} row - Current notice
 * @param {number | undefined} saved - Personal override
 * @param {number} now - Snapshot time
 */
export const readState = (row, saved, now) => {
  if (saved !== undefined && (saved <= 0 || saved > now)) {
    return saved;
  }
  if (row.kind === 'activity' && (row.initiallyRead || row.at <= now - day)) {
    return -1;
  }
  return undefined;
};

/** @param {Item[]} rows - Visible occurrences, newest first
 * @param {number} now - Snapshot time
 * @returns Group caption with the time range only when it applies */
const caption = (rows, now) => {
  const label = rows[0].activity === 'finished' ? 'jobs finished' : 'updates';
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
 */
export const groupNotices = (rows, state, now) => {
  /** @type {Map<string,Item[]>} */
  const groups = new Map();
  for (const row of rows) {
    if ((state.get(row.key) ?? 0) > now) {
      continue;
    }
    let id = row.key;
    if (row.kind === 'activity') {
      id = row.activity ?? 'status';
    } else if (row.kind === 'alert') {
      id = JSON.stringify([row.title, row.detail, row.severity]);
    }
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return new Map([...groups.values()].map(group => [group[0].key, group]));
};

/**
 * Rebuild after a personal change so hidden rows cannot stay in a group.
 * @param {Item[]} rows - Current sources
 * @param {Map<string,number|undefined>} state - Personal decisions
 * @param {Set<string>} muted - Hidden kinds
 * @param {number} now - Snapshot time
 */
export const feedOf = (rows, state, muted, now) => {
  const groups = groupNotices(rows, state, now);
  let informational = 0;
  return [...groups.values()]
    .filter(
      ([row]) =>
        !muted.has(row.kind) && (actionable(row) || ++informational <= limit)
    )
    .map(group => {
      const [row, ...earlier] = group;
      const expand = row.kind === 'activity' && earlier.length;
      return {
        ...row,
        actionable: actionable(row),
        read: group.every(entry => state.get(entry.key) === -1),
        occurrences: group.length,
        summary: expand ? caption(group, now) : undefined,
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
