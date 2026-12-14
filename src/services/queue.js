import { z } from "zod";

import { PROVIDER_IDS } from "../config/settings.js";
import { conflict, invalid, notFound } from "../core/errors.js";
import { ID_PREFIX, newId, randomToken } from "../core/ids.js";
import { ACTIVE_STATES, ACTIVE_STATES_SQL, toJob, toLeasedJob } from "./job-model.js";
import { createKvService } from "./kv.js";
import { forUpdate, fromJson, parseInput, prioritySchema, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */
/** @import { Job, LeasedJob, JobState } from './job-model.js' */
/** @import { SettingsService } from './settings.js' */
/** @import { ProjectsService } from './projects.js' */

export const RANK_STEP = 1024;
const MIN_RANK_GAP = 1e-6;
const LEASE_CANDIDATES = 50;
/** kv namespace, per node: the last lease request `{ requestId, jobId, agentTokenId? }`. */
export const LEASE_REQUESTS = "cluster-lease-requests";
/** Every label the job needs is one of the node's (bound as a JSON array). */
const LABELS_FIT = {
  sqlite: "NOT EXISTS (SELECT 1 FROM json_each(jobs.labels) WHERE value NOT IN (SELECT value FROM json_each(?)))",
  postgres: "labels <@ ?::jsonb",
};
const CLEAR_EVENT_IDS = 500;
/** The most of a job's result.md the store keeps (characters). */
export const RESULT_TEXT_MAX = 64 * 1024;

export const enqueueSchema = z.strictObject({
  project: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().min(1).max(200_000),
  kind: z.enum(["agent", "review"]).default("agent"),
  parentId: z.string().min(1).nullable().optional(),
  provider: z.enum(PROVIDER_IDS).optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  accountId: z.string().min(1).nullable().optional(),
  mode: z.enum(["rw", "ro"]).optional(),
  baseRef: z.string().min(1).max(200).nullable().optional(),
  branch: z
    .string()
    .min(1)
    .max(200)
    .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/)
    .nullable()
    .optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).default([]),
  nodeAffinity: z.string().min(1).nullable().optional(),
  priority: prioritySchema.default(0),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

const MOVES = /** @type {const} */ (["up", "down", "top", "bottom"]);

/**
 * @typedef {object} QueueOptions
 * @property {number} [leaseTtlMs]                           default 60 s
 * @property {(attempt: number) => number} [backoffMs]     delay before a retryable failure is picked up again
 */

/** @param {any} row */
const subject = (row) => ({ kind: "job", id: row.id });

/**
 * @param {any} row
 * @param {string} token
 */
function assertHolder(row, token) {
  if (row.lease_token !== token || !ACTIVE_STATES.includes(row.state)) {
    throw conflict(`job ${row.id} is not leased with this token (state ${row.state})`);
  }
}

/** @param {number} attempt */
export const defaultBackoffMs = (attempt) => Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 15 * 60_000);

/**
 * The crash-safe job queue. Every state change is a single UPDATE guarded by the expected state (and, for lease
 * holders, the lease token), so a node whose lease was reclaimed can never overwrite the job's new owner.
 * @param {ServiceDeps} deps
 * @param {{ settings: SettingsService, projects: ProjectsService }} services
 * @param {QueueOptions} [options]
 */
export function createQueueService(deps, { settings, projects }, options = {}) {
  const { store, tx, clock } = deps;
  const kv = createKvService(deps);
  const leaseTtlMs = options.leaseTtlMs ?? 60_000;
  const backoffMs = options.backoffMs ?? defaultBackoffMs;
  const lockSuffix = forUpdate(store);
  const skipLockedSuffix = store.driver === "postgres" ? " FOR UPDATE SKIP LOCKED" : "";

  /**
   * @param {string} id
   * @returns {Promise<any>}
   */
  const getRow = async (id) => {
    const row = await store.get(`SELECT * FROM jobs WHERE id = ?${lockSuffix}`, [id]);
    if (!row) throw notFound(`job ${id} not found`);
    return row;
  };

  /** @param {string} id */
  const reload = async (id) => {
    const row = await store.get("SELECT * FROM jobs WHERE id = ?", [id]);
    return toJob(row);
  };

  /** @param {number} priority */
  const endRank = async (priority) => {
    const row = await store.get("SELECT MAX(rank) AS r FROM jobs WHERE state = 'queued' AND priority = ?", [priority]);
    return row?.r === null || row?.r === undefined ? RANK_STEP : Number(row.r) + RANK_STEP;
  };

  /** @param {number} priority */
  const renumber = async (priority) => {
    const rows = await store.all(
      "SELECT id FROM jobs WHERE state = 'queued' AND priority = ? ORDER BY rank ASC, created_at ASC",
      [priority],
    );
    for (const [index, row] of rows.entries()) {
      await store.run("UPDATE jobs SET rank = ? WHERE id = ?", [(index + 1) * RANK_STEP, row.id]);
    }
  };

  const queuedOrder = () =>
    store.all(
      `SELECT id, priority, rank FROM jobs WHERE state = 'queued' ORDER BY priority DESC, rank ASC, created_at ASC`,
    );

  /**
   * Shared by `fail` and `reclaimExpired`: back to queued with backoff, or parked once attempts run out.
   * @param {any} row
   * @param {{ error: string, retryable: boolean, exitCode?: number | null, guardToken: string | null }} failure
   * @returns {Promise<'requeued' | 'parked' | 'failed'>}
   */
  const applyFailure = async (row, failure) => {
    const now = clock.now();
    const error = failure.error.slice(0, 4000);
    const guard = failure.guardToken === null ? "" : " AND lease_token = ?";
    const guardParams = failure.guardToken === null ? [] : [failure.guardToken];
    const exitCode = failure.exitCode ?? null;
    /** @type {'requeued' | 'parked' | 'failed'} */
    let outcome;
    let result;
    const attempts = Number(row.attempts) + 1;
    if (!failure.retryable) {
      outcome = "failed";
      result = await store.run(
        `UPDATE jobs SET state = 'failed', attempts = ?, error = ?, exit_code = ?, finished_at = ?, updated_at = ?,
           lease_token = NULL, lease_expires_at = NULL
         WHERE id = ? AND state IN ${ACTIVE_STATES_SQL}${guard}`,
        [attempts, error, exitCode, now, now, row.id, ...guardParams],
      );
    } else if (attempts >= Number(row.max_attempts)) {
      outcome = "parked";
      const metadata = { ...fromJson(row.metadata, {}), parkReason: "attempts" };
      result = await store.run(
        `UPDATE jobs SET state = 'parked', attempts = ?, error = ?, exit_code = ?, finished_at = ?, updated_at = ?,
           lease_token = NULL, lease_expires_at = NULL, metadata = ?
         WHERE id = ? AND state IN ${ACTIVE_STATES_SQL}${guard}`,
        [attempts, error, exitCode, now, now, toJson(metadata), row.id, ...guardParams],
      );
    } else {
      outcome = "requeued";
      result = await store.run(
        `UPDATE jobs SET state = 'queued', attempts = ?, error = ?, exit_code = ?, available_at = ?, updated_at = ?,
           lease_node = NULL, lease_token = NULL, lease_expires_at = NULL, pid = NULL, started_at = NULL
         WHERE id = ? AND state IN ${ACTIVE_STATES_SQL}${guard}`,
        [attempts, error, exitCode, now + backoffMs(attempts), now, row.id, ...guardParams],
      );
    }
    if (result.changes === 0) throw conflict(`job ${row.id} lease lost`);
    const data = { jobId: row.id, projectId: row.project_id, nodeId: row.lease_node, attempts, error };
    if (outcome === "failed") await tx.append("job.failed", subject(row), data);
    else if (outcome === "parked") await tx.append("job.parked", subject(row), { ...data, reason: "attempts" });
    else {
      await tx.append("job.requeued", subject(row), {
        ...data,
        reason: "retry",
        availableAt: now + backoffMs(attempts),
      });
    }
    return outcome;
  };

  const service = {
    /**
     * @param {z.input<typeof enqueueSchema>} input
     * @param {{ by: string }} actor
     * @returns {Promise<Job>}
     */
    async enqueue(input, actor) {
      const data = parseInput(enqueueSchema, input, "job");
      const project = await projects.get(data.project);
      const swarm = await settings.get("swarm");
      const id = newId(ID_PREFIX.job);
      const provider =
        data.provider ?? (data.kind === "review" ? (swarm.review.provider ?? swarm.provider) : swarm.provider);
      await tx.run(async () => {
        if (data.parentId) {
          const parent = await store.get("SELECT id FROM jobs WHERE id = ?", [data.parentId]);
          if (!parent) throw invalid(`parent job ${data.parentId} not found`);
        }
        const now = clock.now();
        const rank = await endRank(data.priority);
        await store.run(
          `INSERT INTO jobs (id, project_id, title, prompt, kind, parent_id, provider, model, account_id, mode, base_ref,
             branch, labels, node_affinity, priority, rank, state, attempts, max_attempts, created_by, created_at,
             updated_at, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)`,
          [
            id,
            project.id,
            data.title,
            data.prompt,
            data.kind,
            data.parentId ?? null,
            provider,
            data.model ?? (provider === swarm.provider ? swarm.model : null),
            data.accountId ?? null,
            data.mode ?? swarm.defaultMode,
            data.baseRef ?? project.defaultBranch,
            data.branch ?? null,
            toJson(data.labels),
            data.nodeAffinity ?? null,
            data.priority,
            rank,
            data.maxAttempts ?? swarm.maxAttempts,
            actor.by,
            now,
            now,
            toJson(data.metadata),
          ],
        );
        await tx.append(
          "job.queued",
          { kind: "job", id },
          { jobId: id, projectId: project.id, title: data.title, priority: data.priority, by: actor.by },
        );
      });
      return reload(id);
    },

    /**
     * Queue view in scheduling order. Default states: queued, leased, running, parked.
     * @param {{ state?: JobState | JobState[], project?: string }} [query]
     * @returns {Promise<Job[]>}
     */
    async list(query = {}) {
      const states = query.state === undefined ? ["queued", "leased", "running", "parked"] : [query.state].flat();
      /** @type {(string | number)[]} */
      const params = [...states];
      let where = `state IN (${states.map(() => "?").join(", ")})`;
      if (query.project) {
        const project = await projects.get(query.project);
        where += " AND project_id = ?";
        params.push(project.id);
      }
      const rows = await store.all(
        `SELECT * FROM jobs WHERE ${where} ORDER BY priority DESC, rank ASC, created_at ASC LIMIT 5000`,
        params,
      );
      const queued = await queuedOrder();
      const order = new Map(queued.map((row, index) => [row.id, index + 1]));
      return rows.map((row) => {
        const job = toJob(row);
        const position = order.get(job.id);
        return position === undefined ? job : { ...job, position };
      });
    },

    /**
     * Atomically leases the first eligible queued job for a node. Returns null when nothing is eligible or the node
     * is at capacity/draining. With a `requestId`, a request repeated because its response was lost gets the job the
     * first one leased, as long as the node still holds it.
     * @param {{ nodeId: string, capacity?: number | null, labels?: string[], projects?: string[],
     *   requestId?: string }} request
     * @returns {Promise<LeasedJob | null>}
     */
    async lease(request) {
      return tx.run(async () => {
        // READ COMMITTED lets two concurrent leases for one node both pass the capacity count, and a retry miss the
        // first request's record; sqlite's BEGIN IMMEDIATE already serializes them.
        if (store.driver === "postgres") {
          await store.get("SELECT pg_advisory_xact_lock(hashtext('vespiary.lease:' || ?))", [request.nodeId]);
        }
        if (request.requestId) {
          const last = await kv.get(LEASE_REQUESTS, request.nodeId);
          if (last?.requestId === request.requestId) {
            const held = await store.get("SELECT * FROM jobs WHERE id = ? AND lease_node = ? AND state = 'leased'", [
              last.jobId,
              request.nodeId,
            ]);
            if (held) return toLeasedJob(held);
          }
        }
        const node = await store.get("SELECT draining FROM nodes WHERE id = ?", [request.nodeId]);
        if (node && Number(node.draining) === 1) return null;
        if (request.capacity !== undefined && request.capacity !== null) {
          const active = await store.get(
            `SELECT COUNT(*) AS n FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL}`,
            [request.nodeId],
          );
          if (Number(active?.n) >= request.capacity) return null;
        }
        const now = clock.now();
        /** @type {(string | number)[]} */
        const params = [now, request.nodeId, toJson(request.labels ?? [])];
        let projectFilter = "";
        if (request.projects?.length) {
          projectFilter = `AND project_id IN (${request.projects.map(() => "?").join(", ")})`;
          params.push(...request.projects);
        }
        // Eligibility is filtered here, not after the LIMIT, so jobs this node cannot take never hide ones it can.
        const candidates = await store.all(
          `SELECT * FROM jobs
           WHERE state = 'queued' AND (available_at IS NULL OR available_at <= ?)
             AND (node_affinity IS NULL OR node_affinity = ?)
             AND ${LABELS_FIT[store.driver]}
             ${projectFilter}
           ORDER BY priority DESC, rank ASC, created_at ASC LIMIT ${LEASE_CANDIDATES}`,
          params,
        );
        const token = randomToken(24);
        // Candidates are read without locks; the guarded UPDATE claims one, and a row another node claimed first
        // (Postgres re-checks the WHERE after waiting on its lock) just moves us on to the next.
        let row = null;
        for (const candidate of candidates) {
          const updated = await store.run(
            `UPDATE jobs SET state = 'leased', lease_node = ?, lease_token = ?, lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND state = 'queued'`,
            [request.nodeId, token, now + leaseTtlMs, now, candidate.id],
          );
          if (updated.changes === 1) {
            row = candidate;
            break;
          }
        }
        if (!row) return null;
        await tx.append("job.leased", subject(row), {
          jobId: row.id,
          projectId: row.project_id,
          nodeId: request.nodeId,
        });
        const leased = await store.get("SELECT * FROM jobs WHERE id = ?", [row.id]);
        if (request.requestId) {
          await kv.set(LEASE_REQUESTS, request.nodeId, { requestId: request.requestId, jobId: row.id });
        }
        return toLeasedJob(leased);
      });
    },

    /**
     * Extends the lease. Throws E_CONFLICT when the token no longer holds the job: the caller must stop the work.
     * @param {string} id
     * @param {string} token
     * @returns {Promise<{ leaseExpiresAt: number }>}
     */
    async heartbeat(id, token) {
      const leaseExpiresAt = clock.now() + leaseTtlMs;
      const result = await store.run(
        `UPDATE jobs SET lease_expires_at = ? WHERE id = ? AND lease_token = ? AND state IN ${ACTIVE_STATES_SQL}`,
        [leaseExpiresAt, id, token],
      );
      if (result.changes === 0) throw conflict(`job ${id} lease lost`);
      return { leaseExpiresAt };
    },

    /**
     * @param {string} id
     * @param {string} token
     * @param {{ pid?: number | null, branch?: string | null }} [info]
     * @returns {Promise<Job>}
     */
    async markRunning(id, token, info = {}) {
      await tx.run(async () => {
        const row = await getRow(id);
        assertHolder(row, token);
        const now = clock.now();
        await store.run(
          `UPDATE jobs SET state = 'running', pid = ?, branch = COALESCE(?, branch), started_at = COALESCE(started_at, ?),
             lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND lease_token = ?`,
          [info.pid ?? null, info.branch ?? null, now, now + leaseTtlMs, now, id, token],
        );
        if (row.state === "leased") {
          await tx.append("job.started", subject(row), {
            jobId: id,
            projectId: row.project_id,
            nodeId: row.lease_node,
            pid: info.pid ?? null,
          });
        }
      });
      return reload(id);
    },

    /**
     * @param {string} id
     * @param {string} token
     * @param {{ exitCode?: number | null, resultSummary?: string | null, resultText?: string | null,
     *   metadata?: Record<string, unknown> }} [result]  `resultText`: the job's result.md
     * @returns {Promise<Job>}
     */
    async complete(id, token, result = {}) {
      await tx.run(async () => {
        const row = await getRow(id);
        assertHolder(row, token);
        const now = clock.now();
        const metadata = { ...fromJson(row.metadata, {}), ...result.metadata };
        await store.run(
          `UPDATE jobs SET state = 'succeeded', exit_code = ?, result_summary = ?, error = NULL, finished_at = ?,
             updated_at = ?, lease_token = NULL, lease_expires_at = NULL, metadata = ?
           WHERE id = ? AND lease_token = ?`,
          [result.exitCode ?? 0, result.resultSummary?.slice(0, 4000) ?? null, now, now, toJson(metadata), id, token],
        );
        if (result.resultText) {
          await store.run(
            `INSERT INTO job_results (job_id, text, at) VALUES (?, ?, ?)
             ON CONFLICT (job_id) DO UPDATE SET text = excluded.text, at = excluded.at`,
            [id, result.resultText.slice(0, RESULT_TEXT_MAX), now],
          );
        }
        await tx.append("job.succeeded", subject(row), {
          jobId: id,
          projectId: row.project_id,
          nodeId: row.lease_node,
          title: row.title,
        });
      });
      return reload(id);
    },

    /**
     * @param {string} id
     * @param {string} token
     * @param {{ error: string, retryable?: boolean, exitCode?: number | null }} failure
     * @returns {Promise<Job>}
     */
    async fail(id, token, failure) {
      await tx.run(async () => {
        const row = await getRow(id);
        assertHolder(row, token);
        await applyFailure(row, {
          error: failure.error,
          retryable: failure.retryable ?? true,
          exitCode: failure.exitCode,
          guardToken: token,
        });
      });
      return reload(id);
    },

    /**
     * Requeues (or parks) every leased/running job whose lease expired: its node crashed or lost contact. Safe to call
     * from every node at any time.
     * @returns {Promise<{ requeued: string[], parked: string[] }>}
     */
    async reclaimExpired() {
      return tx.run(async () => {
        const now = clock.now();
        const rows = await store.all(
          `SELECT * FROM jobs WHERE state IN ${ACTIVE_STATES_SQL} AND lease_expires_at < ?${skipLockedSuffix}`,
          [now],
        );
        /** @type {{ requeued: string[], parked: string[] }} */
        const out = { requeued: [], parked: [] };
        for (const row of rows) {
          const outcome = await applyFailure(row, {
            error: `lease expired: node ${row.lease_node ?? "?"} stopped heartbeating`,
            retryable: true,
            guardToken: row.lease_token,
          });
          if (outcome === "parked") out.parked.push(row.id);
          else out.requeued.push(row.id);
        }
        return out;
      });
    },

    /**
     * In-process (executor reattach): this node's leased/running jobs with their lease tokens.
     * @param {string} nodeId
     * @returns {Promise<LeasedJob[]>}
     */
    async leasedBy(nodeId) {
      const rows = await store.all(
        `SELECT * FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL} ORDER BY created_at`,
        [nodeId],
      );
      return rows.map(toLeasedJob);
    },

    /**
     * @param {string} id
     * @param {{ by: string, reason?: string }} actor
     * @returns {Promise<Job>}
     */
    async cancel(id, actor) {
      await tx.run(async () => {
        const row = await getRow(id);
        if (!["queued", "leased", "running", "parked"].includes(row.state)) {
          throw conflict(`job ${id} is ${row.state} and cannot be cancelled`);
        }
        const now = clock.now();
        await store.run(
          `UPDATE jobs SET state = 'cancelled', finished_at = ?, updated_at = ?, error = ?, lease_token = NULL,
             lease_expires_at = NULL
           WHERE id = ? AND state = ?`,
          [now, now, actor.reason ?? `cancelled by ${actor.by}`, id, row.state],
        );
        await tx.append("job.cancelled", subject(row), {
          jobId: id,
          projectId: row.project_id,
          nodeId: row.lease_node,
          previousState: row.state,
          pid: row.pid === null ? null : Number(row.pid),
          by: actor.by,
        });
      });
      return reload(id);
    },

    /**
     * Holds a queued job: it stays out of scheduling (state parked, reason held) until resumed.
     * @param {string} id
     * @param {{ by: string }} actor
     * @returns {Promise<Job>}
     */
    async park(id, actor) {
      await tx.run(async () => {
        const row = await getRow(id);
        if (row.state !== "queued") throw conflict(`only queued jobs can be parked (job ${id} is ${row.state})`);
        const metadata = { ...fromJson(row.metadata, {}), parkReason: "held" };
        await store.run(
          "UPDATE jobs SET state = 'parked', updated_at = ?, metadata = ? WHERE id = ? AND state = 'queued'",
          [clock.now(), toJson(metadata), id],
        );
        await tx.append("job.parked", subject(row), {
          jobId: id,
          projectId: row.project_id,
          reason: "held",
          by: actor.by,
        });
      });
      return reload(id);
    },

    /**
     * Parked or cancelled → queued at its old place, attempts reset.
     * @param {string} id
     * @param {{ by: string }} actor
     * @returns {Promise<Job>}
     */
    async resume(id, actor) {
      await tx.run(async () => {
        const row = await getRow(id);
        if (row.state !== "parked" && row.state !== "cancelled") {
          throw conflict(`only parked or cancelled jobs can be resumed (job ${id} is ${row.state})`);
        }
        const { parkReason: _parkReason, ...metadata } = fromJson(row.metadata, {});
        await store.run(
          `UPDATE jobs SET state = 'queued', attempts = 0, available_at = NULL, error = NULL, finished_at = NULL,
             lease_node = NULL, lease_token = NULL, lease_expires_at = NULL, pid = NULL, updated_at = ?, metadata = ?
           WHERE id = ? AND state = ?`,
          [clock.now(), toJson(metadata), id, row.state],
        );
        await tx.append("job.requeued", subject(row), {
          jobId: id,
          projectId: row.project_id,
          reason: "resume",
          by: actor.by,
        });
      });
      return reload(id);
    },

    /**
     * Failed, parked or cancelled → queued at the end of its priority, attempts and results reset.
     * @param {string} id
     * @param {{ by: string }} actor
     * @returns {Promise<Job>}
     */
    async retry(id, actor) {
      await tx.run(async () => {
        const row = await getRow(id);
        if (!["failed", "parked", "cancelled"].includes(row.state)) {
          throw conflict(`only failed, parked or cancelled jobs can be retried (job ${id} is ${row.state})`);
        }
        const rank = await endRank(Number(row.priority));
        const { parkReason: _parkReason, ...metadata } = fromJson(row.metadata, {});
        await store.run(
          `UPDATE jobs SET state = 'queued', attempts = 0, rank = ?, available_at = NULL, error = NULL, exit_code = NULL,
             result_summary = NULL, started_at = NULL, finished_at = NULL, lease_node = NULL, lease_token = NULL,
             lease_expires_at = NULL, pid = NULL, updated_at = ?, metadata = ?
           WHERE id = ? AND state = ?`,
          [rank, clock.now(), toJson(metadata), id, row.state],
        );
        await tx.append("job.requeued", subject(row), {
          jobId: id,
          projectId: row.project_id,
          reason: "retry",
          by: actor.by,
        });
      });
      return reload(id);
    },

    /**
     * Re-ranks a queued job one step or to an end of the queue. Jumping over a job of another priority takes that
     * job's priority, so the visible order always changes the way the human asked.
     * @param {string} id
     * @param {'up' | 'down' | 'top' | 'bottom'} to
     * @param {{ by: string }} actor
     * @returns {Promise<Job>}
     */
    async move(id, to, actor) {
      if (!MOVES.includes(to)) throw invalid(`move must be one of ${MOVES.join(", ")}`);
      await tx.run(async () => {
        const row = await getRow(id);
        if (row.state !== "queued") throw conflict(`only queued jobs can be moved (job ${id} is ${row.state})`);
        const order = await queuedOrder();
        const index = order.findIndex((item) => item.id === id);
        const others = order.filter((item) => item.id !== id);
        /** @type {Record<typeof to, number>} */
        const targets = { up: index - 1, down: index + 1, top: 0, bottom: others.length };
        const target = Math.max(0, Math.min(others.length, targets[to]));
        if (target === index) return;
        const upward = target < index;
        const neighbour = upward ? others[target] : others[target - 1];
        const priority = Number(neighbour?.priority ?? row.priority);

        /** @param {any[]} list */
        const computeRank = (list) => {
          const before = list[target - 1];
          const after = list[target];
          const lo = before && Number(before.priority) === priority ? Number(before.rank) : null;
          const hi = after && Number(after.priority) === priority ? Number(after.rank) : null;
          if (lo === null && hi === null) return { rank: RANK_STEP, tight: false };
          if (lo === null) return { rank: /** @type {number} */ (hi) - RANK_STEP, tight: false };
          if (hi === null) return { rank: lo + RANK_STEP, tight: false };
          return { rank: (lo + hi) / 2, tight: hi - lo < MIN_RANK_GAP };
        };

        const first = computeRank(others);
        let rank = first.rank;
        if (first.tight) {
          await renumber(priority);
          const fresh = await queuedOrder();
          ({ rank } = computeRank(fresh.filter((item) => item.id !== id)));
        }
        await store.run("UPDATE jobs SET priority = ?, rank = ?, updated_at = ? WHERE id = ?", [
          priority,
          rank,
          clock.now(),
          id,
        ]);
        await tx.append("job.moved", subject(row), {
          jobId: id,
          projectId: row.project_id,
          to,
          priority,
          previousPriority: Number(row.priority),
          by: actor.by,
        });
      });
      return reload(id);
    },

    /**
     * @param {string} id
     * @param {number} priority
     * @param {{ by: string }} actor
     * @returns {Promise<Job>}
     */
    async setPriority(id, priority, actor) {
      const value = parseInput(prioritySchema, priority, "priority");
      await tx.run(async () => {
        const row = await getRow(id);
        if (row.state !== "queued" && row.state !== "parked") {
          throw conflict(`priority can only change while queued or parked (job ${id} is ${row.state})`);
        }
        if (Number(row.priority) === value) return;
        const rank = await endRank(value);
        await store.run("UPDATE jobs SET priority = ?, rank = ?, updated_at = ? WHERE id = ?", [
          value,
          rank,
          clock.now(),
          id,
        ]);
        await tx.append("job.moved", subject(row), {
          jobId: id,
          projectId: row.project_id,
          to: "priority",
          priority: value,
          previousPriority: Number(row.priority),
          by: actor.by,
        });
      });
      return reload(id);
    },

    /**
     * Cancels every queued (or parked) job, optionally of one project.
     * @param {{ project?: string, state?: 'queued' | 'parked' }} filter
     * @param {{ by: string }} actor
     * @returns {Promise<{ cancelled: number, ids: string[] }>}
     */
    async clear(filter, actor) {
      const state = filter.state ?? "queued";
      if (state !== "queued" && state !== "parked") throw invalid("clear only applies to queued or parked jobs");
      let project = null;
      if (filter.project) project = await projects.get(filter.project);
      return tx.run(async () => {
        const rows = await store.all(
          `SELECT id FROM jobs WHERE state = ?${project ? " AND project_id = ?" : ""}${lockSuffix}`,
          project ? [state, project.id] : [state],
        );
        const now = clock.now();
        const ids = rows.map((row) => /** @type {string} */ (row.id));
        for (const jobId of ids) {
          await store.run(
            `UPDATE jobs SET state = 'cancelled', finished_at = ?, updated_at = ?, error = ? WHERE id = ? AND state = ?`,
            [now, now, `queue cleared by ${actor.by}`, jobId, state],
          );
        }
        await tx.append("queue.cleared", null, {
          count: ids.length,
          state,
          projectId: project?.id ?? null,
          ids: ids.slice(0, CLEAR_EVENT_IDS),
          by: actor.by,
        });
        return { cancelled: ids.length, ids };
      });
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createQueueService>} QueueService */
