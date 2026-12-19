import { digestLine } from './notifications.mjs';
import { effectivePermissions, listensTo } from './permissions.mjs';
import { sqlList, fromJson, toJson } from './utils.mjs';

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
      ? /** @type {string[]} */ (parts)
          .map(key => lines?.get(key))
          .filter(Boolean)
          .join('\n')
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
 * inbox: (person: Person) => ReturnType<typeof import('./notifications.mjs').inboxOf>
 * }} ChatDeps
 */

// Old digests have no source keys. Exclude their unlinked outbound copies
// even on databases still receiving writes from a previous daemon.
const legacyDigest = `direction = 'out' AND request_id IS NULL AND kind IN ('text','notice')
  AND (text LIKE 'warning · % · %' OR text LIKE 'critical · % · %'
    OR text LIKE 'info · % · %' OR text LIKE 'success · % · %')`;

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
      `((project_id IS NULL AND kind <> 'approval') OR project_id IN (${allowed}))`,
      `NOT EXISTS (SELECT 1 FROM ${required} WHERE value NOT IN (${allowed}))`
    );
    params.push(...projects, ...projects, ...projects, ...projects);
  }
};

/**
 * Apply the same current rights before pagination and before counting.
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Thread owner
 * @param {boolean} [posts] - Only direct notifications, never derived digests
 * @returns Visible rows and their current digest lines
 */
const visibility = async (
  { people, store, inbox },
  personId,
  posts = false
) => {
  const person = await people.get(personId, { idOnly: true });
  const { projects, actions } = effectivePermissions(person);
  const conditions = ['person_id = ?'];
  const params = [personId];
  if (
    !listensTo(person, { chatKind: 'dm', channelId: 'web' }) ||
    !actions.some(action => action === 'ask' || action === 'request')
  ) {
    conditions.push('1=0');
  }
  if (!person.roles.includes('owner')) {
    conditions.push('owner_only = 0');
  }
  const matches = person.roles.map(role => {
    params.push(`%"${role}"%`);
    return 'required_roles LIKE ?';
  });
  conditions.push(`(${['required_roles IS NULL', ...matches].join(' OR ')})`);
  if (!actions.includes('approve')) {
    conditions.push("kind <> 'approval'");
  }
  conditions.push(
    "(kind <> 'approval' OR EXISTS (SELECT 1 FROM approvals a WHERE a.id = web_chat_messages.approval_id))"
  );
  restrictProjects(projects, store.driver, conditions, params);
  conditions.push(`NOT (${legacyDigest})`);
  /** @type {Map<string,string>} */
  const lines = new Map();
  if (posts) {
    conditions.push(
      "direction = 'out' AND notification_kind IS NOT NULL AND kind <> 'digest'"
    );
    return { sql: conditions.join(' AND '), params, lines };
  }
  const digest = await store.get(
    "SELECT 1 FROM web_chat_messages WHERE person_id = ? AND kind = 'digest' LIMIT 1",
    [personId]
  );
  if (digest) {
    const { items } = await inbox(person);
    for (const row of items) {
      lines.set(row.key, digestLine(row));
    }
  }
  if (lines.size) {
    conditions.push(`(kind <> 'digest' OR ${digestVisible[store.driver]})`);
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
 * @param {{ after?: number, before?:number, limit?: number }} [page] - Where to start, and
 * how many
 * @returns {Promise<WebChatMessage[]>} The messages
 */
export const list = async (deps, personId, page = {}) => {
  const { store } = deps;
  const { sql, params, lines } = await visibility(deps, personId);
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
 * @returns {Promise<{ readId: number, unread: number }>} The last message
 * read, and the answers since
 */
export const readState = async (deps, personId) => {
  const { store } = deps;
  const { sql, params } = await visibility(deps, personId);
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
 * @param {ChatDeps} deps - Services
 * @param {string} personId - Thread owner
 */
export const notices = async (deps, personId) => {
  const { sql, params } = await visibility(deps, personId, true);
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
