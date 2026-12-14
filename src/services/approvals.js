import { z } from "zod";

import { conflict, forbidden, invalid, notFound } from "../core/errors.js";
import { ID_PREFIX, newApprovalRef, newId, normalizeApprovalRef } from "../core/ids.js";
import { TRUSTED_ROLES } from "./people.js";
import { clampLimit, fromJson, parseInput, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */
/** @import { SettingsService } from './settings.js' */

const POLL_MS = 2000;

/** An approval `queue_clear` files for itself and then acts on. */
export const QUEUE_CLEAR_KIND = "queue.clear";
/**
 * Kinds Vespiary files and later acts on. Nobody else may create one, so what humans approve under such a kind is
 * always Vespiary's own wording of the action, never a caller's.
 */
const SYSTEM_KINDS = [QUEUE_CLEAR_KIND];

/**
 * @typedef {object} Approval
 * @property {string} id
 * @property {string} ref
 * @property {string} kind
 * @property {string} summary
 * @property {Record<string, unknown>} detail
 * @property {string} requestedBy
 * @property {string | null} sessionId
 * @property {string | null} jobId
 * @property {'pending' | 'approved' | 'denied' | 'expired' | 'cancelled'} state
 * @property {string | null} decidedBy
 * @property {string | null} decidedVia
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {number | null} decidedAt
 */

export const createApprovalSchema = z.strictObject({
  kind: z.string().trim().min(1).max(64),
  summary: z.string().trim().min(1).max(2000),
  detail: z.record(z.string(), z.unknown()).default({}),
  requestedBy: z.string().trim().min(1).max(200),
  sessionId: z.string().min(1).max(200).nullable().optional(),
  jobId: z.string().min(1).nullable().optional(),
  timeoutSec: z.number().int().min(5).max(86_400).optional(),
});

/**
 * @param {any} row
 * @returns {Approval}
 */
function toApproval(row) {
  return {
    id: row.id,
    ref: row.ref,
    kind: row.kind,
    summary: row.summary,
    detail: fromJson(row.detail, {}),
    requestedBy: row.requested_by,
    sessionId: row.session_id ?? null,
    jobId: row.job_id ?? null,
    state: row.state,
    decidedBy: row.decided_by ?? null,
    decidedVia: row.decided_via ?? null,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
  };
}

/**
 * @param {ServiceDeps} deps
 * @param {{ settings: SettingsService }} services
 * @param {{ pollMs?: number }} [options]
 */
export function createApprovalsService({ store, tx, clock, events }, { settings }, options = {}) {
  const pollMs = options.pollMs ?? POLL_MS;

  /**
   * @param {string} idOrRef
   * @returns {Promise<Approval>}
   */
  const get = async (idOrRef) => {
    const row = await store.get("SELECT * FROM approvals WHERE id = ? OR ref = ?", [
      idOrRef,
      normalizeApprovalRef(idOrRef),
    ]);
    if (!row) throw notFound(`approval ${idOrRef} not found`);
    return toApproval(row);
  };

  const uniqueRef = async () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const ref = newApprovalRef(attempt < 8 ? 4 : 6);
      const existing = await store.get("SELECT id FROM approvals WHERE ref = ?", [ref]);
      if (!existing) return ref;
    }
    throw conflict("could not allocate an approval ref");
  };

  /**
   * @param {any} row
   */
  const expireRow = async (row) => {
    const result = await store.run(
      "UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending'",
      [clock.now(), row.id],
    );
    if (result.changes === 0) return false;
    await tx.append(
      "approval.expired",
      { kind: "approval", id: row.id },
      { approvalId: row.id, ref: row.ref, kind: row.kind },
    );
    return true;
  };

  const service = {
    get,

    /**
     * @param {z.input<typeof createApprovalSchema>} input
     * @param {{ system?: boolean }} [origin]  `system` only from Vespiary's own code, to file a reserved kind
     * @returns {Promise<Approval>}
     */
    async create(input, origin = {}) {
      const data = parseInput(createApprovalSchema, input, "approval");
      if (SYSTEM_KINDS.includes(data.kind) && !origin.system) {
        throw invalid(`approval kind ${data.kind} is reserved for Vespiary itself`);
      }
      if (data.jobId) {
        const job = await store.get("SELECT id FROM jobs WHERE id = ?", [data.jobId]);
        if (!job) throw notFound(`job ${data.jobId} not found`);
      }
      const messaging = await settings.get("messaging");
      const timeoutSec = data.timeoutSec ?? messaging.approvals.timeoutSec;
      const id = newId(ID_PREFIX.approval);
      await tx.run(async () => {
        const ref = await uniqueRef();
        const now = clock.now();
        await store.run(
          `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, session_id, job_id, state, created_at,
             expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          [
            id,
            ref,
            data.kind,
            data.summary,
            toJson(data.detail),
            data.requestedBy,
            data.sessionId ?? null,
            data.jobId ?? null,
            now,
            now + timeoutSec * 1000,
          ],
        );
        await tx.append(
          "approval.requested",
          { kind: "approval", id },
          {
            approvalId: id,
            ref,
            kind: data.kind,
            summary: data.summary,
            requestedBy: data.requestedBy,
            jobId: data.jobId ?? null,
            expiresAt: now + timeoutSec * 1000,
          },
        );
      });
      return get(id);
    },

    /**
     * @param {{ state?: Approval['state'], limit?: number }} [query]
     * @returns {Promise<Approval[]>}
     */
    async list(query = {}) {
      const [sql, params] = query.state
        ? ["SELECT * FROM approvals WHERE state = ? ORDER BY id DESC LIMIT ?", [query.state, clampLimit(query.limit)]]
        : ["SELECT * FROM approvals ORDER BY id DESC LIMIT ?", [clampLimit(query.limit)]];
      const rows = await store.all(sql, params);
      return rows.map(toApproval);
    },

    /** @returns {Promise<Approval[]>} pending and not yet expired, oldest first */
    async pending() {
      const rows = await store.all(
        "SELECT * FROM approvals WHERE state = 'pending' AND expires_at > ? ORDER BY created_at ASC",
        [clock.now()],
      );
      return rows.map(toApproval);
    },

    /**
     * Only a pending, unexpired approval can be decided, and only by someone holding `owner` or `approver`.
     * @param {string} ref  ref (case-insensitive) or id
     * @param {{ approve: boolean, by: string, via: string, roles: string[] }} decision
     * @returns {Promise<Approval>}
     */
    async decide(ref, decision) {
      if (!decision.roles.some((role) => /** @type {readonly string[]} */ (TRUSTED_ROLES).includes(role))) {
        throw forbidden("only owners and approvers can decide approvals");
      }
      const id = await tx.run(async () => {
        const approval = await get(ref);
        const row = await store.get("SELECT * FROM approvals WHERE id = ?", [approval.id]);
        if (approval.state !== "pending") throw conflict(`approval ${approval.ref} is already ${approval.state}`);
        const now = clock.now();
        if (approval.expiresAt <= now) {
          await expireRow(row);
          return { expired: approval.ref };
        }
        const state = decision.approve ? "approved" : "denied";
        const result = await store.run(
          `UPDATE approvals SET state = ?, decided_by = ?, decided_via = ?, decided_at = ?
           WHERE id = ? AND state = 'pending'`,
          [state, decision.by, decision.via, now, approval.id],
        );
        if (result.changes === 0) throw conflict(`approval ${approval.ref} was decided concurrently`);
        await tx.append(
          "approval.decided",
          { kind: "approval", id: approval.id },
          {
            approvalId: approval.id,
            ref: approval.ref,
            kind: approval.kind,
            approved: decision.approve,
            state,
            by: decision.by,
            via: decision.via,
            jobId: approval.jobId,
          },
        );
        return approval.id;
      });
      if (typeof id !== "string") throw conflict(`approval ${id.expired} has expired`);
      return get(id);
    },

    /**
     * @param {string} idOrRef
     * @param {{ by: string }} actor
     * @returns {Promise<Approval>}
     */
    async cancel(idOrRef, actor) {
      const approval = await get(idOrRef);
      await tx.run(async () => {
        const result = await store.run(
          "UPDATE approvals SET state = 'cancelled', decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending'",
          [actor.by, clock.now(), approval.id],
        );
        if (result.changes === 0) throw conflict(`approval ${approval.ref} is not pending`);
        await tx.append(
          "approval.decided",
          { kind: "approval", id: approval.id },
          {
            approvalId: approval.id,
            ref: approval.ref,
            kind: approval.kind,
            approved: false,
            state: "cancelled",
            by: actor.by,
          },
        );
      });
      return get(approval.id);
    },

    /** @returns {Promise<string[]>} ids expired by this call */
    async expireDue() {
      return tx.run(async () => {
        const rows = await store.all("SELECT * FROM approvals WHERE state = 'pending' AND expires_at <= ?", [
          clock.now(),
        ]);
        /** @type {string[]} */
        const expired = [];
        for (const row of rows) {
          const done = await expireRow(row);
          if (done) expired.push(row.id);
        }
        return expired;
      });
    },

    /**
     * Resolves once the approval leaves `pending` (or with it still pending after `timeoutMs`). Wakes on the local
     * bus and also polls the row, so a decision taken on another node is seen without the event tail.
     * @param {string} idOrRef
     * @param {number} timeoutMs
     * @returns {Promise<Approval>}
     */
    async waitFor(idOrRef, timeoutMs) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      let approval = await get(idOrRef);
      while (approval.state === "pending") {
        if (approval.expiresAt <= clock.now()) {
          await service.expireDue();
          approval = await get(approval.id);
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const target = approval.id;
        await events.waitFor(
          "approval.*",
          (event) => event.subjectId === target && event.type !== "approval.requested",
          Math.min(pollMs, remaining),
        );
        approval = await get(target);
      }
      return approval;
    },

    /**
     * Remembers which chat message announced an approval, so quotes and reactions on it can decide it.
     * @param {string} approvalId
     * @param {string} channelId
     * @param {string} messageId
     */
    async addMessage(approvalId, channelId, messageId) {
      await store.run(
        `INSERT INTO approval_messages (approval_id, channel_id, message_id) VALUES (?, ?, ?)
         ON CONFLICT (channel_id, message_id) DO NOTHING`,
        [approvalId, channelId, messageId],
      );
    },

    /**
     * @param {string} channelId
     * @param {string} messageId
     * @returns {Promise<Approval | null>}
     */
    async findByMessage(channelId, messageId) {
      const row = await store.get(
        `SELECT a.* FROM approvals a JOIN approval_messages m ON m.approval_id = a.id
         WHERE m.channel_id = ? AND m.message_id = ?`,
        [channelId, messageId],
      );
      return row ? toApproval(row) : null;
    },

    async countPending() {
      const row = await store.get("SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending' AND expires_at > ?", [
        clock.now(),
      ]);
      return Number(row?.n ?? 0);
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createApprovalsService>} ApprovalsService */
