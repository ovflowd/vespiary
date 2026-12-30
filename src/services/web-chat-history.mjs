import { can, historyGrants, projectResource } from '#access/index.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { digestBatch, digestLine } from './notifications.mjs';
import { listensTo } from './permissions.mjs';

/** @import { inboxOf } from './notifications.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import {Person,ServiceDeps,Services,WebChatMessage} from './types.d.ts' */

/** The most messages one read returns. */
const PAGE_LIMIT = 200;

/**
 * A message row as the API returns it.
 *
 * @param {Row} row - The row
 * @param {Map<string,string>} [lines] - Authorized digest lines by notification key
 * @returns {WebChatMessage} The message
 */
export const messageOf = (row, lines) => {
  const digest = row.kind === 'digest';
  const parts = fromJson(row.parts, []);
  return {
    id: Number(row.id),
    direction: row.direction,
    kind: digest ? 'notice' : row.kind,
    text: digest
      ? digestBatch(
          /** @type {string[]} */ (parts).flatMap(key => lines?.get(key) ?? [])
        ).text
      : row.text,
    parts: digest ? [] : parts,
    requestId: row.request_id ?? null,
    receivedAt: row.received_at === null ? null : Number(row.received_at),
    createdAt: Number(row.created_at),
  };
};

/**
 * @typedef {ServiceDeps & {
 * people: Services['people'],
 * inbox: (person: Person) => ReturnType<typeof inboxOf>
 * }} ChatDeps
 */

// Old digests have no per-item access metadata. Keep the rows but never
// replay them, whether the adapter stored them as text or as notices.
const legacy = `required_projects IS NULL AND direction = 'out'
  AND (request_id IS NULL OR request_id = '')`;
const legacyDigest = `(${legacy}
  AND kind IN ('text', 'notice')
  AND (text LIKE 'warning · %' OR text LIKE 'critical · %' OR text LIKE 'info · %'
    OR text LIKE 'success · %'))`;

/**
 * Project metadata alone cannot identify the capability an old reply used.
 * @param {'sqlite' | 'postgres'} driver - Store dialect
 * @returns {string} The SQL condition
 */
const legacyJobReply = driver => `(required_permission IS NULL
  AND direction = 'out' AND kind = 'text' AND COALESCE(request_id, '') = ''
  AND (legacy_aggregate = 1
    OR (notification_kind IS NULL AND (project_id IS NOT NULL
      OR COALESCE(${driver === 'postgres' ? 'jsonb_array_length' : 'json_array_length'}(required_projects), 0) > 0))
    OR text LIKE '🧠 **Orchestrator**%' OR text LIKE '⚙️ **Jobs**%'
    OR text LIKE '**Queue** (%)%' OR text = 'The queue is empty.'
    OR text LIKE '**Running** (%)%'
    OR (text LIKE '**%** \`j_%\`%' AND text LIKE '%State %, priority %, attempt %')
    OR text LIKE '\`%\` matches % jobs; give more of the id.'
    OR text LIKE 'Cancelled \`%\` %'
    OR text LIKE 'Parked \`%\`.'
    OR text LIKE 'Resumed \`%\`.'
    OR text LIKE 'Moved \`%\` %'
    OR text LIKE '\`%\` now has priority %.'
    OR text LIKE 'This cancels % queued job(s)%'
    OR text LIKE 'Cleared % queued job(s).'
    OR text = 'Nothing queued to clear.'))`;

/** @typedef {'all'|'conversation'|'notifications'} View */
const conversation = `(kind = 'text' AND (direction = 'in'
  OR COALESCE(request_id, '') <> ''
  OR (notification_kind IS NULL AND text NOT LIKE 'ℹ️ **%**%'))
  OR (kind = 'progress' AND COALESCE(request_id, '') <> ''))`;

/** Match at least one authorized key before applying a limit or counting. */
const digestVisible = {
  sqlite:
    'EXISTS (SELECT 1 FROM json_each(parts) WHERE value IN (SELECT value FROM json_each(?)))',
  postgres:
    'EXISTS (SELECT 1 FROM jsonb_array_elements_text(parts) WHERE value IN (SELECT jsonb_array_elements_text(?::jsonb)))',
};

/**
 * A combined post needs continuing access to every project it mentions.
 * @param {string[] | null} projects - Allowed ids or names
 * @param {string} driver - Store dialect
 * @param {string[]} conditions - Visibility predicates
 * @param {string[]} params - Query parameters
 */
const restrictProjects = (projects, driver, conditions, params) => {
  if (projects) {
    const required =
      driver === 'postgres'
        ? 'jsonb_array_elements_text(required_projects) AS needed(value)'
        : 'json_each(required_projects)';
    const allowed = projects.length
      ? `SELECT id FROM projects WHERE id IN ${sqlList(projects)} OR name IN ${sqlList(projects)}`
      : 'SELECT id FROM projects WHERE 1=0';
    conditions.push(
      'legacy_aggregate = 0',
      `((project_id IS NULL AND kind <> 'approval') OR project_id IN (${allowed}))`,
      // A legacy relay could stop before recording the message id. If no reply
      // matches this copy, any restricted reply on the request could be its source.
      `NOT (direction = 'out' AND project_id IS NULL AND EXISTS (
        SELECT 1 FROM replies p WHERE p.request_id = web_chat_messages.request_id
          AND p.project_id IS NOT NULL AND p.project_id NOT IN (${allowed})
          AND (p.platform_message_id = CAST(web_chat_messages.id AS TEXT) OR NOT EXISTS (
            SELECT 1 FROM replies matched WHERE matched.request_id = p.request_id
              AND matched.platform_message_id = CAST(web_chat_messages.id AS TEXT)
          ))
      ))`,
      `NOT EXISTS (SELECT 1 FROM ${required} WHERE value NOT IN (${allowed}))`
    );
    const bindings = [...projects, ...projects];
    params.push(...bindings, ...bindings, ...bindings);
  }
};

const RECEIVE = 'notifications.receive:';

/**
 * @param {ServiceDeps['store']} store - Store
 * @param {string[]} ids - Project ids
 * @returns {Promise<Map<string,string>>} Names of those that still exist
 */
const projectNames = async (store, ids) => {
  if (!ids.length) {
    return new Map();
  }
  const rows = await store.all(
    `SELECT id, name FROM projects WHERE id IN ${sqlList(ids)}`,
    ids
  );
  return new Map(rows.map(row => [row.id, row.name]));
};

/**
 * The notification grants this person still holds for what is already stored.
 * @param {ChatDeps} deps - Services
 * @param {Person} person - Current thread owner
 * @returns {Promise<string[]>} Allowed permission and project pairs
 */
const receivable = async ({ store }, person) => {
  const stored = await store.all(
    `SELECT DISTINCT required_permission AS permission, project_id AS project
     FROM web_chat_messages WHERE person_id = ? AND required_permission LIKE ?`,
    [person.id, `${RECEIVE}%`]
  );
  const ids = stored.flatMap(row => (row.project ? [row.project] : []));
  const known = await projectNames(store, ids);
  const pairs = [];
  for (const { permission, project } of stored) {
    const name = known.get(project);
    if (project && name === undefined) {
      continue;
    }
    const resource = projectResource(
      project ? { id: project, name: String(name) } : null
    );
    if (can(person, permission, resource)) {
      pairs.push(`${permission}|${project ?? ''}`);
    }
  }
  return pairs;
};

/**
 * Reject legacy replies with unknown permissions along with revoked capabilities.
 * @param {ChatDeps} deps - Services
 * @param {Person} person - Current thread owner
 * @param {ReturnType<typeof historyGrants>['actions']} actions - The owner's effective actions
 * @param {{conditions: string[], params: string[]}} query - Visibility predicates and their parameters
 */
const restrictReplyPermissions = async (deps, person, actions, query) => {
  const permissions = [];
  if (can(person, 'job.view')) {
    permissions.push('job.view');
  }
  if (can(person, 'job.approve')) {
    permissions.push('job.approve');
  }
  if (actions.includes('queue')) {
    permissions.push('queue');
  }
  const pairs = await receivable(deps, person);
  const direct = permissions.length
    ? ` OR required_permission IN ${sqlList(permissions)}`
    : '';
  const kinds = pairs.length
    ? ` OR (required_permission LIKE '${RECEIVE}%' AND required_permission || '|' || COALESCE(project_id, '') IN ${sqlList(pairs)})`
    : '';
  query.conditions.push(`(required_permission IS NULL${direct}${kinds})`);
  query.params.push(...permissions, ...pairs);
};

/**
 * The current line of every digest item this person may still read.
 * @param {ChatDeps} deps - Services
 * @param {Person} person - Thread owner
 * @param {Map<string,string>} lines - Filled by authorized item key
 */
const digestLines = async (deps, person, lines) => {
  const digest = await deps.store.get(
    "SELECT 1 FROM web_chat_messages WHERE person_id = ? AND kind = 'digest' LIMIT 1",
    [person.id]
  );
  if (digest) {
    const { items } = await deps.inbox(person);
    for (const row of items) {
      lines.set(row.key, digestLine(row));
      if (row.kind === 'activity') {
        for (const entry of row.history ?? []) {
          lines.set(entry.key, digestLine({ ...row, ...entry }));
        }
      }
    }
  }
};

/**
 * Apply the same current rights before pagination and before counting.
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Thread owner
 * @param {View} [view] - Section of the transcript
 * @returns {Promise<{ sql: string; params: string[]; lines: Map<string, string>; }>} Visible rows and their current digest lines
 */
const visibility = async (deps, personId, view = 'all') => {
  const person = await deps.people.get(personId, { idOnly: true });
  const { projects, actions, owner, roles } = historyGrants(person);
  const conditions = ['person_id = ?'];
  const params = [personId];
  if (
    !listensTo(person, { chatKind: 'dm', channelId: 'web' }) ||
    !actions.some(action => action === 'ask' || action === 'request')
  ) {
    conditions.push('1=0');
  }
  if (!owner) {
    conditions.push(
      'owner_only = 0',
      "(direction = 'in' OR kind = 'digest' OR required_roles IS NOT NULL OR required_projects IS NOT NULL OR project_id IS NOT NULL)"
    );
  }
  const matches = roles.map(role => {
    params.push(`%"${role}"%`);
    return 'required_roles LIKE ?';
  });
  conditions.push(`(${['required_roles IS NULL', ...matches].join(' OR ')})`);
  await restrictReplyPermissions(deps, person, actions, { conditions, params });
  if (!can(person, 'job.approve')) {
    conditions.push("kind <> 'approval'");
  }
  conditions.push(
    "(kind <> 'approval' OR EXISTS (SELECT 1 FROM approvals a WHERE a.id = web_chat_messages.approval_id))"
  );
  restrictProjects(projects, deps.store.driver, conditions, params);
  conditions.push(
    `NOT ${legacyDigest}`,
    `NOT ${legacyJobReply(deps.store.driver)}`
  );
  /** @type {Map<string,string>} */
  const lines = new Map();
  if (view === 'conversation') {
    conditions.push(conversation);
    return { sql: conditions.join(' AND '), params, lines };
  }
  if (view === 'notifications') {
    conditions.push(
      "direction = 'out' AND notification_kind IS NOT NULL AND kind <> 'digest'"
    );
    return { sql: conditions.join(' AND '), params, lines };
  }
  await digestLines(deps, person, lines);
  if (lines.size) {
    conditions.push(
      `(kind <> 'digest' OR ${digestVisible[deps.store.driver]})`
    );
    params.push(toJson([...lines.keys()]));
  } else {
    conditions.push("kind <> 'digest'");
  }
  return { sql: conditions.join(' AND '), params, lines };
};

/**
 * A person's messages after `after`, oldest first; without `after`, the
 * newest page.
 *
 * @param {ChatDeps} deps - The store
 * @param {string} personId - Whose thread
 * @param {{ after?: number, before?:number, limit?: number, view?:View }} [page] - Where to start, and
 * how many
 * @returns {Promise<WebChatMessage[]>} The messages
 */
export const list = async (deps, personId, page = {}) => {
  const { store } = deps;
  const { sql, params, lines } = await visibility(deps, personId, page.view);
  const limit = Math.min(page.limit ?? PAGE_LIMIT, PAGE_LIMIT);

  if (page.after !== undefined) {
    const rows = await store.all(
      `SELECT * FROM web_chat_messages WHERE ${sql} AND id > ?
       ORDER BY id LIMIT ?`,
      [...params, page.after, limit]
    );

    return rows.map(row => messageOf(row, lines));
  }

  const rows = await store.all(
    `SELECT * FROM web_chat_messages WHERE ${sql}
     ${page.before === undefined ? '' : 'AND id < ?'} ORDER BY id DESC LIMIT ?`,
    page.before === undefined
      ? [...params, limit]
      : [...params, page.before, limit]
  );

  return rows.map(row => messageOf(row, lines)).toReversed();
};

/**
 * How far a person read, and how many answers came after that.
 *
 * @param {ChatDeps} deps - The store
 * @param {string} personId - Whose thread
 * @param {View} [view] - Section of the transcript
 * @returns {Promise<{ readId: number, unread: number }>} The last message
 * read, and the answers since
 */
export const readState = async (deps, personId, view = 'all') => {
  const { store } = deps;
  const { sql, params } = await visibility(deps, personId, view);
  const read = await store.get(
    'SELECT read_id FROM web_chat_reads WHERE person_id = ?',
    [personId]
  );
  const readId = read ? Number(read.read_id) : 0;
  const count = await store.get(
    `SELECT COUNT(*) AS n FROM web_chat_messages
     WHERE ${sql} AND direction = 'out' AND id > ?`,
    [...params, readId]
  );

  return { readId, unread: Number(count?.n ?? 0) };
};

/**
 * Page activity independently so progress can't push an action out of the inbox.
 * Fetch older queued posts and intervening recoveries under the same visibility
 * predicate. The inbox matches the older posts to their original keys.
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Thread owner
 * @param {Record<string,number>} [pending] - Retained occurrences by time
 * @returns {Promise<{ id: number, text: string, kind: string, read: boolean,
 * at: number, outsideWindow: boolean }[]>} Recent posts and retention candidates
 */
export const notices = async (deps, personId, pending) => {
  const { sql, params } = await visibility(deps, personId, 'notifications');
  const fields = 'id, text, notification_kind, notification_read, created_at';
  const since = Object.values(pending ?? {}).reduce(
    (first, at) => Math.min(first, at),
    Infinity
  );
  const posts = [];
  for (const [operator, limit] of /** @type {const} */ ([
    ['=', 50],
    ['<>', 1000],
  ])) {
    const query = `SELECT ${fields} FROM web_chat_messages WHERE ${sql}
      AND notification_kind ${operator} 'activity'`;
    const recent = await deps.store.all(`${query} ORDER BY id DESC LIMIT ?`, [
      ...params,
      limit,
    ]);
    posts.push(...recent.map(row => ({ row, outsideWindow: false })));
    if (recent.length === limit && Number.isFinite(since)) {
      const older = await deps.store.all(
        `${query} AND id < ? AND created_at >= ? ORDER BY id DESC`,
        [...params, recent.at(-1)?.id, since]
      );
      for (const row of older) {
        posts.push({ row, outsideWindow: true });
      }
    }
  }
  return posts
    .map(({ row, outsideWindow }) => ({
      id: Number(row.id),
      text: String(row.text),
      kind: String(row.notification_kind),
      read: Boolean(row.notification_read),
      at: Number(row.created_at),
      outsideWindow,
    }))
    .toSorted((a, b) => b.id - a.id);
};
