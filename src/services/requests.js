import { z } from "zod";

import { conflict, invalid, notFound } from "../core/errors.js";
import { ID_PREFIX, newId } from "../core/ids.js";
import { clampLimit, parseInput, prioritySchema } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

/**
 * @typedef {object} Reply
 * @property {string} id
 * @property {string} requestId
 * @property {string} text
 * @property {string} by
 * @property {number} at
 * @property {number | null} deliveredAt
 */

/**
 * @typedef {object} HumanRequest
 * @property {string} id
 * @property {string} title
 * @property {string} text
 * @property {'mcp' | 'chat' | 'web' | 'cli'} source
 * @property {string | null} channelId
 * @property {string | null} chatKind
 * @property {string | null} chatId
 * @property {string | null} personId
 * @property {string} fromLabel
 * @property {string | null} sessionId
 * @property {string | null} accountRef
 * @property {'open' | 'closed'} status
 * @property {number} priority
 * @property {number} repliesSeen  how many of its replies the poster has read
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {Reply[]} [replies]
 */

/** Open requests one caller (`accountRef`) may have at a time, so a looping agent cannot flood the orchestrator. */
const MAX_OPEN_PER_ACCOUNT = 100;

/** The text of a request or of a reply to one. */
export const requestTextSchema = z.string().trim().min(1).max(50_000);

export const postSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  text: requestTextSchema,
  source: z.enum(["mcp", "chat", "web", "cli"]),
  channelId: z.string().min(1).nullable().optional(),
  chatKind: z.enum(["group", "dm"]).nullable().optional(),
  chatId: z.string().min(1).nullable().optional(),
  personId: z.string().min(1).nullable().optional(),
  fromLabel: z.string().trim().min(1).max(200),
  sessionId: z.string().min(1).max(200).nullable().optional(),
  accountRef: z.string().min(1).max(200).nullable().optional(),
  priority: prioritySchema.default(0),
});

/**
 * @param {any} row
 * @returns {HumanRequest}
 */
function toRequest(row) {
  return {
    id: row.id,
    title: row.title,
    text: row.text,
    source: row.source,
    channelId: row.channel_id ?? null,
    chatKind: row.chat_kind ?? null,
    chatId: row.chat_id ?? null,
    personId: row.person_id ?? null,
    fromLabel: row.from_label,
    sessionId: row.session_id ?? null,
    accountRef: row.account_ref ?? null,
    status: row.status,
    priority: Number(row.priority),
    repliesSeen: Number(row.replies_seen),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * @param {any} row
 * @returns {Reply}
 */
function toReply(row) {
  return {
    id: row.id,
    requestId: row.request_id,
    text: row.text,
    by: row.by,
    at: Number(row.at),
    deliveredAt: row.delivered_at === null || row.delivered_at === undefined ? null : Number(row.delivered_at),
  };
}

/** @param {string} text */
const titleFrom = (text) => {
  const line = text.split("\n", 1)[0]?.trim() ?? "";
  return line.length > 80 ? `${line.slice(0, 77)}...` : line || "request";
};

/**
 * Requests are messages for the orchestrator (from humans over chat/web, or from agents over MCP) and their replies.
 * @param {ServiceDeps} deps
 */
export function createRequestsService({ store, tx, clock }) {
  /** @param {string[]} ids */
  const repliesFor = async (ids) => {
    /** @type {Map<string, Reply[]>} */
    const map = new Map(ids.map((id) => [id, []]));
    if (ids.length === 0) return map;
    const rows = await store.all(
      `SELECT * FROM replies WHERE request_id IN (${ids.map(() => "?").join(", ")}) ORDER BY at ASC, id ASC`,
      ids,
    );
    for (const row of rows) map.get(row.request_id)?.push(toReply(row));
    return map;
  };

  /** @param {any[]} rows */
  const withReplies = async (rows) => {
    const requests = rows.map(toRequest);
    const replies = await repliesFor(requests.map((request) => request.id));
    return requests.map((request) => ({ ...request, replies: replies.get(request.id) ?? [] }));
  };

  const service = {
    /**
     * @param {z.input<typeof postSchema>} input
     * @returns {Promise<HumanRequest>}
     */
    async post(input) {
      const data = parseInput(postSchema, input, "request");
      const id = newId(ID_PREFIX.request);
      const now = clock.now();
      const title = data.title ?? titleFrom(data.text);
      await tx.run(async () => {
        if (data.accountRef) {
          const open = await store.get("SELECT COUNT(*) AS n FROM requests WHERE account_ref = ? AND status = 'open'", [
            data.accountRef,
          ]);
          if (Number(open?.n) >= MAX_OPEN_PER_ACCOUNT) {
            throw conflict(`${open?.n} requests from this caller are still open: wait for replies before posting more`);
          }
        }
        await store.run(
          `INSERT INTO requests (id, title, text, source, channel_id, chat_kind, chat_id, person_id, from_label,
             session_id, account_ref, status, priority, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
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
          ],
        );
        await tx.append(
          "request.posted",
          { kind: "request", id },
          {
            requestId: id,
            title,
            source: data.source,
            from: data.fromLabel,
            personId: data.personId ?? null,
            channelId: data.channelId ?? null,
            priority: data.priority,
          },
        );
      });
      return service.get(id);
    },

    /**
     * @param {string} id
     * @returns {Promise<HumanRequest>}
     */
    async get(id) {
      const row = await store.get("SELECT * FROM requests WHERE id = ?", [id]);
      if (!row) throw notFound(`request ${id} not found`);
      const [request] = await withReplies([row]);
      return /** @type {HumanRequest} */ (request);
    },

    /**
     * @param {{ status?: 'open' | 'closed', limit?: number, before?: string }} [query]
     * @returns {Promise<HumanRequest[]>}
     */
    async list(query = {}) {
      /** @type {string[]} */
      const where = [];
      /** @type {(string | number)[]} */
      const params = [];
      if (query.status) {
        where.push("status = ?");
        params.push(query.status);
      }
      if (query.before) {
        where.push("id < ?");
        params.push(query.before);
      }
      params.push(clampLimit(query.limit, 100, 1000));
      const rows = await store.all(
        `SELECT * FROM requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
        params,
      );
      return withReplies(rows);
    },

    /**
     * Open requests, highest priority first, oldest first within a priority.
     * @returns {Promise<HumanRequest[]>}
     */
    async listOpen() {
      const rows = await store.all(
        "SELECT * FROM requests WHERE status = 'open' ORDER BY priority DESC, created_at ASC LIMIT 1000",
      );
      return withReplies(rows);
    },

    /**
     * @param {string} id
     * @param {string} text
     * @param {{ by: string, close?: boolean }} options
     * @returns {Promise<Reply>}
     */
    async reply(id, text, options) {
      const body = parseInput(requestTextSchema, text, "reply");
      const replyId = newId(ID_PREFIX.reply);
      const now = clock.now();
      await tx.run(async () => {
        const row = await store.get("SELECT * FROM requests WHERE id = ?", [id]);
        if (!row) throw notFound(`request ${id} not found`);
        await store.run("INSERT INTO replies (id, request_id, text, by, at) VALUES (?, ?, ?, ?, ?)", [
          replyId,
          id,
          body,
          options.by,
          now,
        ]);
        await store.run(
          `UPDATE requests SET updated_at = ?${options.close ? ", status = 'closed'" : ""} WHERE id = ?`,
          [now, id],
        );
        const target = {
          requestId: id,
          replyId,
          by: options.by,
          source: row.source,
          channelId: row.channel_id ?? null,
          chatKind: row.chat_kind ?? null,
          chatId: row.chat_id ?? null,
          personId: row.person_id ?? null,
        };
        await tx.append("request.replied", { kind: "request", id }, { ...target, closed: Boolean(options.close) });
        if (options.close && row.status === "open") {
          await tx.append("request.closed", { kind: "request", id }, { requestId: id, by: options.by });
        }
      });
      return { id: replyId, requestId: id, text: body, by: options.by, at: now, deliveredAt: null };
    },

    /**
     * @param {string} id
     * @param {{ by: string }} actor
     * @returns {Promise<HumanRequest>}
     */
    async close(id, actor) {
      await tx.run(async () => {
        const row = await store.get("SELECT status FROM requests WHERE id = ?", [id]);
        if (!row) throw notFound(`request ${id} not found`);
        if (row.status === "closed") throw conflict(`request ${id} is already closed`);
        await store.run("UPDATE requests SET status = 'closed', updated_at = ? WHERE id = ?", [clock.now(), id]);
        await tx.append("request.closed", { kind: "request", id }, { requestId: id, by: actor.by });
      });
      return service.get(id);
    },

    /**
     * Records that the poster has read the first `count` replies (MCP get_replies), for its unread count.
     * @param {string} id
     * @param {number} count
     */
    async markRepliesSeen(id, count) {
      await store.run("UPDATE requests SET replies_seen = ? WHERE id = ?", [count, id]);
    },

    /**
     * Requests posted by one MCP session, agent account or person, with their replies (newest first).
     * @param {{ sessionId?: string, accountRef?: string, personId?: string, status?: 'open' | 'closed',
     *   limit?: number }} who
     * @returns {Promise<HumanRequest[]>}
     */
    async mine(who) {
      /** @type {[string, string][]} */
      const keys = [];
      if (who.sessionId) keys.push(["session_id", who.sessionId]);
      if (who.accountRef) keys.push(["account_ref", who.accountRef]);
      if (who.personId) keys.push(["person_id", who.personId]);
      if (keys.length === 0) throw invalid("mine() needs a sessionId, accountRef or personId");
      /** @type {(string | number)[]} */
      const params = keys.map(([, value]) => value);
      let where = `(${keys.map(([column]) => `${column} = ?`).join(" OR ")})`;
      if (who.status) {
        where += " AND status = ?";
        params.push(who.status);
      }
      params.push(clampLimit(who.limit, 50, 500));
      const rows = await store.all(`SELECT * FROM requests WHERE ${where} ORDER BY id DESC LIMIT ?`, params);
      return withReplies(rows);
    },

    /**
     * Open requests nobody has replied to for at least `olderThanMs`.
     * @param {number} olderThanMs
     * @returns {Promise<HumanRequest[]>}
     */
    async unanswered(olderThanMs) {
      const rows = await store.all(
        `SELECT * FROM requests r WHERE r.status = 'open' AND r.created_at <= ?
           AND NOT EXISTS (SELECT 1 FROM replies p WHERE p.request_id = r.id)
         ORDER BY r.priority DESC, r.created_at ASC LIMIT 1000`,
        [clock.now() - olderThanMs],
      );
      return rows.map(toRequest);
    },

    /**
     * Replies not yet delivered back to a chat (messaging), oldest first, with their request's routing fields.
     * @param {{ limit?: number, source?: string }} [options]
     */
    async undeliveredReplies(options = {}) {
      const bySource = options.source ? "AND r.source = ?" : "";
      const rows = await store.all(
        `SELECT p.*, r.source, r.channel_id, r.chat_kind, r.chat_id, r.person_id
         FROM replies p JOIN requests r ON r.id = p.request_id
         WHERE p.delivered_at IS NULL ${bySource} ORDER BY p.at ASC LIMIT ?`,
        [...(options.source ? [options.source] : []), clampLimit(options.limit, 100, 1000)],
      );
      return rows.map((row) => ({
        ...toReply(row),
        source: row.source,
        channelId: row.channel_id ?? null,
        chatKind: row.chat_kind ?? null,
        chatId: row.chat_id ?? null,
        personId: row.person_id ?? null,
      }));
    },

    /** @param {string} replyId */
    async markDelivered(replyId) {
      await store.run("UPDATE replies SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL", [
        clock.now(),
        replyId,
      ]);
    },

    async countOpen() {
      const row = await store.get("SELECT COUNT(*) AS n FROM requests WHERE status = 'open'");
      return Number(row?.n ?? 0);
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createRequestsService>} RequestsService */
