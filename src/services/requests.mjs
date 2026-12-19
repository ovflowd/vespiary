import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import {
  MAX_MINE_LIMIT,
  MAX_OPEN_PER_ACCOUNT,
  MINE_LIMIT,
  REQUEST_TITLE_MAX,
} from './constants.mjs';
import { requestNotices as notices } from './notification-query.mjs';
import { markDelivered, parentOf } from './request-delivery.mjs';
import {
  bindOperations,
  clampLimit,
  forUpdate,
  num,
  parseInput,
  prioritySchema,
  sqlList,
  whereClause,
} from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   HumanRequest,
 *   Reply,
 *   RequestPoster,
 *   RequestsService,
 *   ServiceDeps,
 *   UndeliveredReply,
 * } from './types.d.ts'
 */

/** The text of a request or of a reply to one. */
export const requestTextSchema = z.string().trim().min(1).max(50_000);

export const postSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  text: requestTextSchema,
  source: z.enum(['mcp', 'chat', 'web', 'cli']),
  quotedMessageId: z.string().optional(),
  channelId: z.string().min(1).nullable().optional(),
  chatKind: z.enum(['group', 'dm']).nullable().optional(),
  chatId: z.string().min(1).nullable().optional(),
  personId: z.string().min(1).nullable().optional(),
  fromLabel: z.string().trim().min(1).max(200),
  sessionId: z.string().min(1).max(200).nullable().optional(),
  accountRef: z.string().min(1).max(200).nullable().optional(),
  priority: prioritySchema.default(0),
});

/**
 * @param {Row} row - The request or a reply joined to its request
 * @returns The request's routing fields
 */
const routing = row => ({
  source: row.source,
  channelId: row.channel_id ?? null,
  chatKind: row.chat_kind ?? null,
  chatId: row.chat_id ?? null,
  personId: row.person_id ?? null,
});

/**
 * Maps a `requests` row, without its replies.
 *
 * @param {Row} row - The row
 * @returns {HumanRequest} The request
 */
const toRequest = row => ({
  id: row.id,
  title: row.title,
  parentRequestId: row.parent_request_id ?? null,
  text: row.text,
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
 * Maps a `replies` row.
 *
 * @param {Row} row - The row
 * @returns {Reply} The reply
 */
const toReply = row => ({
  id: row.id,
  requestId: row.request_id,
  text: row.text,
  by: row.by,
  at: Number(row.at),
  deliveredAt: num(row.delivered_at),
});

/**
 * A title from the first line of a request's text.
 *
 * @param {string} text - The request's text
 * @returns {string} The title, shortened with an ellipsis when long
 */
const titleFrom = text => {
  const line = text.split('\n', 1)[0]?.trim() ?? '';

  if (line.length > REQUEST_TITLE_MAX) {
    return `${line.slice(0, REQUEST_TITLE_MAX - 3)}...`;
  }

  return line || 'request';
};

/**
 * Maps request rows and attaches their replies, oldest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Row[]} rows - The `requests` rows
 * @returns {Promise<HumanRequest[]>} The requests with their replies
 */
const withReplies = async ({ store }, rows) => {
  const requests = rows.map(toRequest);

  if (requests.length === 0) {
    return requests;
  }

  const ids = requests.map(request => request.id);
  const replyRows = await store.all(
    `SELECT * FROM replies WHERE request_id IN ${sqlList(ids)} ORDER BY at ASC, id ASC`,
    ids
  );
  const replies = Map.groupBy(replyRows.map(toReply), reply => reply.requestId);

  return requests.map(request => ({
    ...request,
    replies: replies.get(request.id) ?? [],
  }));
};

/**
 * Refuses a post from a caller that already has too many open requests.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} accountRef - The caller
 * @returns {Promise<void>}
 */
const assertUnderOpenLimit = async ({ store }, accountRef) => {
  const open = await store.get(
    "SELECT COUNT(*) AS n FROM requests WHERE account_ref = ? AND status = 'open'",
    [accountRef]
  );

  if (Number(open?.n) >= MAX_OPEN_PER_ACCOUNT) {
    throw conflict(
      `${open?.n} requests from this caller are still open: wait for replies before posting more`
    );
  }
};

/**
 * Reads a request with its replies.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The request id
 * @returns {Promise<HumanRequest>} The request
 */
const get = async (deps, id) => {
  const row = await deps.store.get('SELECT * FROM requests WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`request ${id} not found`);
  }

  const [request] = await withReplies(deps, [row]);

  return /** @type {HumanRequest} */ (request);
};

/**
 * Posts a message for the orchestrator.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof postSchema>} input - The text, where it came from
 * and how to answer
 * @returns {Promise<HumanRequest>} The request
 */
const post = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(postSchema, input, 'request');
  const id = newId(ID_PREFIX.request);
  const now = clock.now();
  const title = data.title ?? titleFrom(data.text);

  await tx.run(async () => {
    if (data.accountRef) {
      await assertUnderOpenLimit(deps, data.accountRef);
    }

    const parentRequestId = await parentOf(deps, data);
    await store.run(
      `INSERT INTO requests (id, title, text, source, channel_id, chat_kind, chat_id, person_id, from_label,
         session_id, account_ref, status, priority, created_at, updated_at, parent_request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      [
        id,
        title,
        data.text,
        data.source,
        data.channelId ?? null,
        data.chatKind ?? null,
        data.chatId ?? null,
        data.personId ?? null,
        data.fromLabel,
        data.sessionId ?? null,
        data.accountRef ?? null,
        data.priority,
        now,
        now,
        parentRequestId,
      ]
    );
    await tx.append(
      'request.posted',
      { kind: 'request', id },
      {
        requestId: id,
        title,
        source: data.source,
        from: data.fromLabel,
        personId: data.personId ?? null,
        channelId: data.channelId ?? null,
        priority: data.priority,
      }
    );
  });

  return get(deps, id);
};

/**
 * Lists requests with their replies, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param
 * {{ status?: 'open' | 'closed', limit?: number, before?: string, personId?: string, holder?:string }}
 * [query] - A status filter, a page cursor, and the person who posted them
 * @returns {Promise<HumanRequest[]>} The requests
 */
const list = async (deps, query = {}) => {
  const { where, params } = whereClause([
    query.status && ['status = ?', query.status],
    query.personId && ['person_id = ?', query.personId],
    query.before && ['id < ?', query.before],
    query.holder && [
      `NOT EXISTS (SELECT 1 FROM leases l WHERE l.name = 'orchestrator.claim:request:' || requests.id AND l.holder <> ?)`,
      query.holder,
    ],
  ]);
  const rows = await deps.store.all(
    `SELECT * FROM requests ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );

  return withReplies(deps, rows);
};

/**
 * Open requests, highest priority first, oldest first within a priority.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<HumanRequest[]>} The requests with their replies
 */
const listOpen = async deps => {
  const rows = await deps.store.all(
    "SELECT * FROM requests WHERE status = 'open' ORDER BY priority DESC, created_at ASC LIMIT 1000"
  );

  return withReplies(deps, rows);
};

/**
 * Appends a reply to a request, closing it when asked.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {string} text - The reply
 * @param {Actor & { close?: boolean }} options - Who replied, and whether
 * this closes the request
 * @returns {Promise<Reply>} The reply
 */
const reply = async ({ store, tx, clock }, id, text, options) => {
  const body = parseInput(requestTextSchema, text, 'reply');
  const replyId = newId(ID_PREFIX.reply);
  const now = clock.now();

  await tx.run(async () => {
    const row = await store.get(
      `SELECT * FROM requests WHERE id = ?${forUpdate(store)}`,
      [id]
    );

    if (!row) {
      throw notFound(`request ${id} not found`);
    }

    if (row.status !== 'open') {
      throw conflict(
        'the request is closed. An admin or orchestrator can reopen it before you reply'
      );
    }

    await store.run(
      'INSERT INTO replies (id, request_id, text, by, at) VALUES (?, ?, ?, ?, ?)',
      [replyId, id, body, options.by, now]
    );
    const closing = Boolean(options.close);

    await store.run(
      `UPDATE requests SET answered_revision = revision, updated_at = ?${closing ? ", status = 'closed', closed_at = ?, closed_by = ?" : ''} WHERE id = ?`,
      closing ? [now, now, options.by, id] : [now, id]
    );
    await tx.append(
      'request.replied',
      { kind: 'request', id },
      {
        requestId: id,
        replyId,
        by: options.by,
        ...routing(row),
        closed: closing,
      }
    );

    if (closing) {
      await tx.append(
        'request.closed',
        { kind: 'request', id },
        { requestId: id, by: options.by }
      );
    }
  });

  return {
    id: replyId,
    requestId: id,
    text: body,
    by: options.by,
    at: now,
    deliveredAt: null,
  };
};

/**
 * Closes an open request, or reopens a closed one, recording who closed it.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {Actor} actor - Who changed it
 * @param {'open' | 'closed'} status - Its new status
 * @returns {Promise<HumanRequest>} The request
 */
const setStatus = async (deps, id, actor, status) => {
  const { store, tx, clock } = deps;
  const closing = status === 'closed';

  await tx.run(async () => {
    const now = clock.now();
    const { changes } = await store.run(
      `UPDATE requests SET status = ?, revision = revision + ?, updated_at = ?, closed_at = ?, closed_by = ?
       WHERE id = ? AND status = ?`,
      [
        status,
        closing ? 0 : 1,
        now,
        closing ? now : null,
        closing ? actor.by : null,
        id,
        closing ? 'open' : 'closed',
      ]
    );

    if (changes !== 1) {
      const row = await store.get('SELECT id FROM requests WHERE id = ?', [id]);
      if (!row) {
        throw notFound(`request ${id} not found`);
      }

      throw conflict(`request ${id} is already ${status}`);
    }

    await tx.append(
      closing ? 'request.closed' : 'request.reopened',
      { kind: 'request', id },
      { requestId: id, by: actor.by }
    );
  });

  return get(deps, id);
};

/**
 * Closes an open request.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {Actor} actor - Who closed it
 * @returns {Promise<HumanRequest>} The closed request
 */
const close = (deps, id, actor) => setStatus(deps, id, actor, 'closed');

/**
 * Reopens a closed request, so the orchestrator picks it up again.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {Actor} actor - Who reopened it
 * @returns {Promise<HumanRequest>} The reopened request
 */
const reopen = (deps, id, actor) => setStatus(deps, id, actor, 'open');

/**
 * Records that the poster has read the first `count` replies (MCP
 * get_replies), for its unread count.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The request id
 * @param {number} count - How many replies were read
 * @returns {Promise<void>}
 */
const markRepliesSeen = async ({ store }, id, count) => {
  await store.run('UPDATE requests SET replies_seen = ? WHERE id = ?', [
    count,
    id,
  ]);
};

/**
 * Requests posted by one MCP session, agent account or person, with their
 * replies, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {RequestPoster} who - Any of the poster's session, account and
 * person, plus a status filter and limit
 * @returns {Promise<HumanRequest[]>} The requests
 */
const mine = async (deps, who) => {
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

  return withReplies(deps, rows);
};

/**
 * Open requests nobody has replied to for at least `olderThanMs`, highest
 * priority first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {number} olderThanMs - How long they have waited at least
 * @returns {Promise<HumanRequest[]>} The requests, without replies
 */
const unanswered = async ({ store, clock }, olderThanMs) => {
  const rows = await store.all(
    `SELECT * FROM requests r WHERE r.status = 'open' AND r.updated_at <= ?
       AND (r.answered_revision IS NULL OR r.answered_revision <> r.revision)
     ORDER BY r.priority DESC, r.created_at ASC LIMIT 1000`,
    [clock.now() - olderThanMs]
  );

  return rows.map(toRequest);
};

/**
 * Replies not yet delivered back to a chat, oldest first, with their
 * request's routing fields.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ limit?: number, source?: string, includeDashboard?: boolean }} [options] - How many at most,
 * their source, and whether to also relay replies to dashboard posters
 * @returns {Promise<UndeliveredReply[]>} The replies
 */
const undeliveredReplies = async ({ store }, options = {}) => {
  const dashboard = options.includeDashboard
    ? " OR (r.source = 'web' AND r.person_id IS NOT NULL)"
    : '';
  const bySource = options.source ? `AND (r.source = ?${dashboard})` : '';
  const rows = await store.all(
    `SELECT p.*, r.source, r.channel_id, r.chat_kind, r.chat_id, r.person_id
     FROM replies p JOIN requests r ON r.id = p.request_id
     WHERE p.delivered_at IS NULL ${bySource} ORDER BY p.at ASC LIMIT ?`,
    [...(options.source ? [options.source] : []), clampLimit(options.limit)]
  );

  return rows.map(row => ({ ...toReply(row), ...routing(row) }));
};

/**
 * How many requests are open.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ personId?: string }} [query] - Only those this person posted
 * @returns {Promise<number>} The count
 */
const countOpen = async ({ store }, query = {}) => {
  const { where, params } = whereClause([
    ["status = 'open'"],
    query.personId && ['person_id = ?', query.personId],
  ]);
  const sql = `SELECT COUNT(*) AS n FROM requests ${where}`;
  const row = await store.get(sql, params);

  return Number(row?.n ?? 0);
};

/**
 * Requests are messages for the orchestrator (from humans over chat or the
 * web, or from agents over MCP) and their replies.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The requests service
 */
export const createRequestsService = deps =>
  bindOperations(deps, {
    post,
    get,
    list,
    listOpen,
    reply,
    close,
    reopen,
    markRepliesSeen,
    mine,
    unanswered,
    notices,
    undeliveredReplies,
    markDelivered,
    countOpen,
  });
