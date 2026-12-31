import { grantedIn, isGranted, isGrantedEverywhere } from '#access/groups.mjs';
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
export const conversation = `(kind = 'text' AND (direction = 'in'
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
 * SQL for a list of projects. Each part uses the parameters once.
 * @param {string[]} projects - Ids or names
 * @param {string} driver - Store dialect
 * @returns {{ allowed: string; mentioned: string; params: string[]; }} The SQL of the allowed and mentioned lists, and their parameters.
 */
const projectList = (projects, driver) => {
  const required =
    driver === 'postgres'
      ? 'jsonb_array_elements_text(required_projects) AS needed(value)'
      : 'json_each(required_projects)';
  const allowed = projects.length
    ? `SELECT id FROM projects WHERE id IN ${sqlList(projects)} OR name IN ${sqlList(projects)}`
    : 'SELECT id FROM projects WHERE 1=0';
  return {
    allowed,
    // A combined post needs every project it mentions.
    mentioned: `NOT EXISTS (SELECT 1 FROM ${required} WHERE value NOT IN (${allowed}))`,
    params: [...projects, ...projects],
  };
};

/**
 * Whether a copy without a project came from a reply about one. A legacy relay
 * could stop before recording the message id: if no reply matches this copy,
 * any such reply on the request could be its source.
 * @param {string} [scope] - Which projects count, all by default
 * @returns {string} The SQL condition
 */
const fromScopedReply = (scope = '') => `EXISTS (
        SELECT 1 FROM replies p WHERE p.request_id = web_chat_messages.request_id
          AND p.project_id IS NOT NULL ${scope}
          AND (p.platform_message_id = CAST(web_chat_messages.id AS TEXT) OR NOT EXISTS (
            SELECT 1 FROM replies matched WHERE matched.request_id = p.request_id
              AND matched.platform_message_id = CAST(web_chat_messages.id AS TEXT)
          ))
      )`;

/**
 * A combined post needs continuing access to every project it mentions.
 * @param {string[] | null} projects - Allowed ids or names
 * @param {string} driver - Store dialect
 * @param {string[]} conditions - Visibility predicates
 * @param {string[]} params - Query parameters
 */
const restrictProjects = (projects, driver, conditions, params) => {
  if (projects) {
    const {
      allowed,
      mentioned,
      params: bindings,
    } = projectList(projects, driver);
    conditions.push(
      'legacy_aggregate = 0',
      `((project_id IS NULL AND kind <> 'approval') OR project_id IN (${allowed}))`,
      `NOT (direction = 'out' AND project_id IS NULL
        AND ${fromScopedReply(`AND p.project_id NOT IN (${allowed})`)})`,
      mentioned
    );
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

/** What a reply can need, and the permission that gives it. */
const REPLY_NEEDS = /** @type {const} */ ([
  ['job.approve', 'approve'],
  ['queue', 'queue'],
  ['operate', 'queue'],
  ['operate', 'operate'],
]);

/**
 * Reject legacy replies with unknown permissions along with revoked
 * capabilities. A permission counts in the projects it was given for: a reply
 * about another one stays hidden, though the person may see that project.
 * @param {ChatDeps} deps - Services
 * @param {Person} person - Current thread owner
 * @param {{conditions: string[], params: string[]}} query - Visibility predicates and their parameters
 */
const restrictReplyPermissions = async (deps, person, query) => {
  const allowed = ['required_permission IS NULL'];
  if (can(person, 'job.view')) {
    allowed.push("required_permission = 'job.view'");
  }
  for (const [need, permission] of REPLY_NEEDS) {
    const projects = grantedIn(person, permission);
    if (projects === null) {
      // Not every `approve` answers what belongs to no project.
      allowed.push(
        isGrantedEverywhere(person, permission)
          ? `required_permission = '${need}'`
          : `(required_permission = '${need}' AND project_id IS NOT NULL)`
      );
    } else if (isGranted(person, permission)) {
      const own = projectList(projects, deps.store.driver);
      allowed.push(
        `(required_permission = '${need}' AND (project_id IS NULL OR project_id IN (${own.allowed})) AND ${own.mentioned})`
      );
      query.params.push(...own.params, ...own.params);
    }
  }
  const pairs = await receivable(deps, person);
  if (pairs.length) {
    allowed.push(
      `(required_permission LIKE '${RECEIVE}%' AND required_permission || '|' || COALESCE(project_id, '') IN ${sqlList(pairs)})`
    );
    query.params.push(...pairs);
  }
  query.conditions.push(`(${allowed.join(' OR ')})`);
};

/**
 * Show approvals of the projects where the person may decide them.
 * @param {ChatDeps} deps - Services
 * @param {Person} person - Current thread owner
 * @param {{conditions: string[], params: string[]}} query - Visibility predicates and their parameters
 */
const restrictApprovals = ({ store }, person, { conditions, params }) => {
  const projects = grantedIn(person, 'approve');
  if (projects) {
    const own = projectList(projects, store.driver);
    conditions.push(`(kind <> 'approval' OR project_id IN (${own.allowed}))`);
    params.push(...own.params);
  } else if (!isGrantedEverywhere(person, 'approve')) {
    conditions.push("(kind <> 'approval' OR project_id IS NOT NULL)");
  }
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
  const conditions = ['person_id = ?', 'cleared = 0'];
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
  await restrictReplyPermissions(deps, person, { conditions, params });
  restrictApprovals(deps, person, { conditions, params });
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
 * @param {{ after?: number, before?:number, limit?: number, conversationId?:string, view?:View }} [page] - Where to start, and
 * how many
 * @returns {Promise<WebChatMessage[]>} The messages
 */
export const list = async (deps, personId, page = {}) => {
  const { store } = deps;
  const visible = await visibility(deps, personId, page.view);
  const { params, lines } = visible;
  const sql = page.conversationId
    ? `${visible.sql} AND conversation_id = ?`
    : visible.sql;
  if (page.conversationId) {
    params.push(page.conversationId);
  }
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
 * @param {string} [conversationId] - Selected conversation
 * @returns {Promise<{ readId: number, unread: number, counts?: Record<string,number> }>} The last message
 * read, and the answers since
 */
export const readState = async (
  deps,
  personId,
  view = 'all',
  conversationId
) => {
  const { store } = deps;
  const { sql, params } = await visibility(deps, personId, view);
  const read = await store.get(
    !conversationId || conversationId === 'main'
      ? 'SELECT read_id FROM web_chat_reads WHERE person_id = ?'
      : 'SELECT read_id FROM web_chat_conversations WHERE person_id=? AND id=?',
    !conversationId || conversationId === 'main'
      ? [personId]
      : [personId, conversationId]
  );
  const readId = read ? Number(read.read_id) : 0;
  const rows = await store.all(
    `SELECT conversation_id, COUNT(*) AS n FROM web_chat_messages
     WHERE ${sql} AND direction = 'out' AND id > COALESCE(
       CASE WHEN conversation_id='main' THEN
         (SELECT read_id FROM web_chat_reads WHERE person_id=?)
       ELSE (SELECT c.read_id FROM web_chat_conversations c WHERE c.person_id=? AND c.id=web_chat_messages.conversation_id) END,0)
     GROUP BY conversation_id`,
    [...params, personId, personId]
  );
  const counts = Object.fromEntries(
    rows.map(row => [String(row.conversation_id), Number(row.n)])
  );
  return conversationId
    ? { readId, unread: counts[conversationId] ?? 0, counts }
    : { readId, unread: counts.main ?? 0 };
};

/**
 * Page activity independently so progress can't push an action out of the inbox.
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Thread owner
 * @returns {Promise<{ id: number, text: string, kind: string, read: boolean,
 * at: number }[]>} The newest activity and actions
 */
export const notices = async (deps, personId) => {
  const { sql, params } = await visibility(deps, personId, 'notifications');
  const fields = 'id, text, notification_kind, notification_read, created_at';
  const recent = await deps.store.all(
    `SELECT ${fields} FROM web_chat_messages WHERE ${sql}
      AND notification_kind = 'activity' ORDER BY id DESC LIMIT 50`,
    params
  );
  const actions = await deps.store.all(
    `SELECT ${fields} FROM web_chat_messages WHERE ${sql}
      AND notification_kind <> 'activity' ORDER BY id DESC LIMIT 1000`,
    params
  );
  return [...recent, ...actions].map(row => ({
    id: Number(row.id),
    text: String(row.text),
    kind: String(row.notification_kind),
    read: Boolean(row.notification_read),
    at: Number(row.created_at),
  }));
};

/**
 * A follow-up may quote only a visible, unscoped answer from this chat: the
 * request it becomes has no project, so it outlives access to one.
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Sender
 * @param {string} messageId - Inbound message
 * @returns {Promise<{at:number,text:string}|null>} Previous answer
 */
export const chatContext = async (deps, personId, messageId) => {
  const { sql, params } = await visibility(deps, personId, 'conversation');
  const row = await deps.store.get(
    `SELECT created_at,text,project_id,required_projects,
 ${fromScopedReply()} AS scoped FROM web_chat_messages
 WHERE ${sql} AND direction='out' AND kind='text' AND request_id IS NOT NULL AND id<?
 AND conversation_id=(SELECT conversation_id FROM web_chat_messages
 WHERE person_id=? AND id=? AND direction='in' AND cleared=0)
 ORDER BY id DESC LIMIT 1`,
    [...params, messageId, personId, messageId]
  );
  if (
    !row ||
    row.project_id !== null ||
    row.scoped ||
    fromJson(row.required_projects, []).length > 0
  ) {
    return null;
  }
  return { at: Number(row.created_at), text: String(row.text) };
};
