import { invalid, notFound } from '#core/errors.mjs';
import { num } from '#store/columns.mjs';
import { sqlList, whereClause } from '#store/sql.mjs';

import {
  MAX_MINE_LIMIT,
  MINE_LIMIT,
  PRIVATE_DECISION,
  UNREADABLE,
} from './constants.mjs';
import { clampLimit } from './pagination.mjs';
import { aadOf, openColumn, readColumn } from './private-text.mjs';
import { seesProject } from './read-scope.mjs';
import { countMatching, oldestFirst, requestFilter } from './request-query.mjs';
import { routing } from './request-thread.mjs';

/** @import { RequestQuery } from './request-query.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   HumanRequest,
 *   Reply,
 *   RequestPoster,
 *   ServiceDeps,
 *   UndeliveredReply,
 * } from './types.d.ts'
 */

/**
 * Maps a `requests` row, without its replies.
 *
 * @param {ServiceDeps['secrets']} secrets - Opens a private chat's text
 * @param {Row} row - The row
 * @returns {HumanRequest} The request
 */
const toRequest = (secrets, row) => ({
  id: row.id,
  kind: row.kind,
  waitingOn: row.waiting_on,
  escalationReason: row.escalation_reason ?? null,
  jobId: row.job_id ?? null,
  approvalRef: row.approval_ref ?? null,
  closeReason: row.close_reason ?? null,
  title: row.title,
  parentRequestId: row.parent_request_id ?? null,
  text: readColumn(
    secrets,
    row.text,
    row.text_sealed,
    aadOf.request(row.id, row.person_id)
  ),
  ...routing(row),
  fromLabel: row.from_label,
  sessionId: row.session_id ?? null,
  accountRef: row.account_ref ?? null,
  status: row.status,
  priority: Number(row.priority),
  repliesSeen: Number(row.replies_seen),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  revision: Number(row.revision),
  closedAt: num(row.closed_at),
  closedBy: row.closed_by ?? null,
});

/**
 * @param {ServiceDeps['secrets']} secrets - Opens a private chat's text
 * @param {Row} row - A `replies` row
 * @returns {string | null} Its text, or null when it cannot be opened
 */
const replyText = (secrets, row) =>
  openColumn(
    secrets,
    row.text,
    row.text_sealed,
    aadOf.reply(row.id, row.request_id)
  );

/**
 * Maps a `replies` row.
 *
 * @param {Row} row - The row
 * @param {string | null} text - What `replyText` gave for it
 * @returns {Reply} The reply
 */
const toReply = (row, text) => ({
  id: row.id,
  requestId: row.request_id,
  text: text ?? UNREADABLE,
  by: row.by,
  at: Number(row.at),
  deliveredAt: num(row.delivered_at),
});

/**
 * Maps request rows and attaches their replies, oldest first.
 *
 * @param {ServiceDeps} deps - The store and master key
 * @param {Row[]} rows - The `requests` rows
 * @param {readonly string[] | null} [scope] - Readable reply projects, or null for all
 * @returns {Promise<HumanRequest[]>} The requests with their replies
 */
const withReplies = async ({ store, secrets }, rows, scope = null) => {
  const requests = rows.map(row => toRequest(secrets, row));

  if (requests.length === 0) {
    return requests;
  }

  const ids = requests.map(request => request.id);
  const replyRows = await store.all(
    `SELECT * FROM replies WHERE request_id IN ${sqlList(ids)} ORDER BY at ASC, id ASC`,
    ids
  );
  const visible = replyRows.filter(
    row => row.project_id === null || seesProject(scope, row.project_id)
  );
  const replies = Map.groupBy(
    visible.map(row => toReply(row, replyText(secrets, row))),
    reply => reply.requestId
  );

  return requests.map(request => ({
    ...request,
    replies: replies.get(request.id) ?? [],
  }));
};

/**
 * Reads a request with its replies.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The request id
 * @param {readonly string[] | null} [scope] - Readable reply projects, or null for all
 * @returns {Promise<HumanRequest>} The request
 */
export const get = async (deps, id, scope = null) => {
  const row = await deps.store.get('SELECT * FROM requests WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`request ${id} not found`);
  }

  const [request] = await withReplies(deps, [row], scope);

  return /** @type {HumanRequest} */ (request);
};

/**
 * @param {ServiceDeps} deps - Store
 * @param {RequestQuery} [query] - Filters and page
 * @param {readonly string[] | null} [scope] - Readable reply projects, or null for all
 * @returns {Promise<HumanRequest[]>} Requests with replies
 */
export const list = async (deps, query = {}, scope = null) => {
  const { where, params } = requestFilter(query);
  const rows = await deps.store.all(
    `SELECT * FROM requests ${where} ${oldestFirst(query.group) ? 'ORDER BY id ASC' : 'ORDER BY id DESC'} LIMIT ? OFFSET ?`,
    [...params, clampLimit(query.limit), query.offset ?? 0]
  );

  return withReplies(deps, rows, scope);
};

/**
 * Open requests, highest priority first, oldest first within a priority.
 *
 * @param {ServiceDeps} deps - The store
 * @param {HumanRequest['waitingOn']} [waitingOn] - Queue
 * @param {readonly string[] | null} [scope] - Readable reply projects, or null for all
 * @param {{ personId?: string, dmReader?: string | null }} [poster] - Only
 * requests by this person, and whose private chats to include
 * @returns {Promise<HumanRequest[]>} The requests with their replies
 */
export const listOpen = async (
  deps,
  waitingOn,
  scope = null,
  { personId, dmReader } = {}
) => {
  const { where, params } = requestFilter({
    status: 'open',
    waitingOn,
    personId,
    dmReader,
  });
  const rows = await deps.store.all(
    `SELECT * FROM requests ${where} ORDER BY priority DESC, created_at ASC LIMIT 1000`,
    params
  );

  return withReplies(deps, rows, scope);
};

/**
 * Records that the poster has read the first `count` replies (MCP
 * get_replies), for its unread count.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The request id
 * @param {number} count - How many replies were read
 * @returns {Promise<void>}
 */
export const markRepliesSeen = async ({ store }, id, count) => {
  await store.run(
    'UPDATE requests SET replies_seen = ? WHERE id = ? AND replies_seen < ?',
    [count, id, count]
  );
};

/**
 * Requests posted by one MCP session, agent account or person, with their
 * replies, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {RequestPoster} who - Any of the poster's session, account and
 * person, plus a status filter and limit
 * @param {readonly string[] | null} [scope] - Readable reply projects, or null for all
 * @returns {Promise<HumanRequest[]>} The requests
 */
export const mine = async (deps, who, scope = null) => {
  const keys = /** @type {[string, string][]} */ (
    [
      ['session_id', who.sessionId],
      ['account_ref', who.accountRef],
      ['person_id', who.personId],
    ].filter(([, value]) => value)
  );

  if (keys.length === 0) {
    throw invalid('mine() needs a sessionId, accountRef or personId');
  }

  const { where, params } = whereClause([
    [
      `(${keys.map(([column]) => `${column} = ?`).join(' OR ')})`,
      ...keys.map(([, value]) => value),
    ],
    who.status && ['status = ?', who.status],
  ]);
  const rows = await deps.store.all(
    `SELECT * FROM requests ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(who.limit, MINE_LIMIT, MAX_MINE_LIMIT)]
  );

  return withReplies(deps, rows, scope);
};

/**
 * Open requests nobody has replied to for at least `olderThanMs`, highest
 * priority first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {number} olderThanMs - How long they have waited at least
 * @param {'agent'|'human'} [waitingOn] - Queue
 * @returns {Promise<HumanRequest[]>} The requests, without replies
 */
export const unanswered = async (
  { store, clock, secrets },
  olderThanMs,
  waitingOn = 'agent'
) => {
  const rows = await store.all(
    `SELECT * FROM requests r WHERE r.waiting_on = ? AND r.updated_at <= ?
     ORDER BY r.priority DESC, r.created_at ASC LIMIT 1000`,
    [waitingOn, clock.now() - olderThanMs]
  );

  return rows.map(row => toRequest(secrets, row));
};

/**
 * Replies not yet delivered back to a chat, oldest first, with their
 * request's routing fields.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ limit?: number, source?: string, includeDashboard?: boolean, heldChannels?:string[] }} [options] - How many at most,
 * their source, and whether to also relay replies to dashboard posters
 * @returns {Promise<UndeliveredReply[]>} The replies
 */
export const undeliveredReplies = async ({ store, secrets }, options = {}) => {
  const dashboard = options.includeDashboard
    ? " OR (r.source = 'web' AND r.person_id IS NOT NULL)"
    : '';
  const held = options.heldChannels ?? [];
  const available = held.length
    ? `AND (r.channel_id IS NULL OR r.channel_id NOT IN ${sqlList(held)})`
    : '';
  const bySource = options.source ? `AND (r.source = ?${dashboard})` : '';
  const rows = await store.all(
    `SELECT p.*, r.source, r.channel_id, r.chat_kind, r.chat_id, r.person_id
     FROM replies p JOIN requests r ON r.id = p.request_id
     WHERE p.delivered_at IS NULL ${bySource} ${available} ORDER BY p.at ASC LIMIT ?`,
    [
      ...(options.source ? [options.source] : []),
      ...held,
      clampLimit(options.limit),
    ]
  );

  return rows.map(row => {
    const text = replyText(secrets, row);

    return {
      ...toReply(row, text),
      ...routing(row),
      projectId: row.project_id,
      // The notice stands in for the words: the relay must not send it.
      ...(text === null && { unreadable: true }),
    };
  });
};

/**
 * A person's oldest message in a chat that still waits for an answer, what
 * the orchestrator owes before what it passed to an owner. A hand-off moves
 * `since` but not `sentAt`.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ personId: string, channelId: string, conversationId?:string }} chat - Whose, and where
 * @returns {Promise<{ id: string, waitingOn: 'agent' | 'human', since: number, sentAt: number, deliveredAt: number | null } | null>}
 * The request it became, or null when nothing is owed
 */
export const owedInChat = async (
  { store },
  { personId, channelId, conversationId }
) => {
  const row = await store.get(
    `SELECT id, waiting_on, escalation_reason, updated_at, wake_at,
       COALESCE((SELECT MAX(m.created_at) FROM web_chat_messages m
         WHERE m.person_id = requests.person_id AND m.request_id = requests.id
           AND m.direction = 'in'),
         created_at) AS sent_at
     FROM requests
     WHERE source = 'chat' AND person_id = ? AND channel_id = ?
       AND status = 'open' AND waiting_on IN ('agent', 'human')
       ${conversationId ? `AND EXISTS (SELECT 1 FROM web_chat_messages m WHERE m.person_id=requests.person_id AND m.request_id=requests.id AND m.direction='in' AND m.cleared<>1 AND m.conversation_id=?)` : ''}
     ORDER BY CASE waiting_on WHEN 'agent' THEN 0 ELSE 1 END, id LIMIT 1`,
    conversationId
      ? [personId, channelId, conversationId]
      : [personId, channelId]
  );

  return row
    ? {
        id: row.id,
        // To its sender, a private chat only a person may decide waits for one.
        waitingOn:
          row.escalation_reason === PRIVATE_DECISION ? 'human' : row.waiting_on,
        since: Number(row.updated_at),
        sentAt: Number(row.sent_at),
        deliveredAt: num(row.wake_at),
      }
    : null;
};

/**
 * How many requests are open.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ personId?: string, dmReader?: string | null }} [query] - Only those
 * this person posted, and whose private chats count
 * @returns {Promise<number>} The count
 */
export const countOpen = (deps, query = {}) =>
  countMatching(deps, {
    status: 'open',
    personId: query.personId,
    dmReader: query.dmReader,
  });
