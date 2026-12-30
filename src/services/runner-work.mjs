import { z } from 'zod';

import { actorName } from '#core/actors.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { RUNNER_JOB_KIND } from './constants.mjs';
import { reload } from './queue/rows.mjs';

/** @import { z as zod } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { RunnerMessage } from '#runners/types.d.ts' */
/** @import { enqueueSchema } from './queue/enqueue.mjs' */
/** @import { Actor, Job, RunnersDeps } from './types.d.ts' */

/** Requests runner sessions post are filed under `runner:...`. */
const RUNNER_REF_LIKE = 'runner:%';

const messageSchema = z.strictObject({
  poolId: z.string().min(1),
  from: z.string().min(1).max(200),
  to: z.string().min(1).max(200).nullable(),
  text: z.string().trim().min(1).max(8000),
});

/**
 * Maps a `runner_messages` row.
 *
 * @param {Row} row - The row
 * @returns {RunnerMessage} The message
 */
const toMessage = row => ({
  id: row.id,
  poolId: row.pool_id,
  from: row.from_ref,
  to: row.to_ref ?? null,
  text: row.text,
  createdAt: Number(row.created_at),
});

/**
 * Stores a message from one runner session to another (or to every session
 * of the pool when `to` is null).
 *
 * @param {RunnersDeps} deps - The store, transactor and clock
 * @param {zod.input<typeof messageSchema>} input - The message
 * @returns {Promise<RunnerMessage>} The message
 */
export const sendMessage = async (deps, input) => {
  const data = parseInput(messageSchema, input, 'runner message');
  const id = newId(ID_PREFIX.runnerMessage);
  const now = deps.clock.now();

  await deps.tx.run(async () => {
    await deps.store.run(
      `INSERT INTO runner_messages (id, pool_id, from_ref, to_ref, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, data.poolId, data.from, data.to, data.text, now]
    );
    await deps.tx.append(
      'runner.message',
      { kind: 'runner', id: data.poolId },
      { messageId: id, from: data.from, to: data.to }
    );
  });

  return {
    id,
    poolId: data.poolId,
    from: data.from,
    to: data.to,
    text: data.text,
    createdAt: now,
  };
};

/**
 * Messages addressed to a session (or to everyone) since a time, oldest
 * first, never its own.
 *
 * @param {RunnersDeps} deps - The store
 * @param {{ ref: string, since: number, limit: number }} query - The
 * reader's ref, the oldest time and how many at most
 * @returns {Promise<RunnerMessage[]>} The messages
 */
export const inbox = async ({ store }, query) => {
  const rows = await store.all(
    `SELECT * FROM runner_messages WHERE created_at >= ? AND from_ref <> ? AND (to_ref IS NULL OR to_ref = ?)
     ORDER BY created_at ASC, id ASC LIMIT ?`,
    [query.since, query.ref, query.ref, query.limit]
  );

  return rows.map(toMessage);
};

/**
 * Deletes messages older than a time.
 *
 * @param {RunnersDeps} deps - The store
 * @param {number} before - The cut-off in ms
 * @returns {Promise<number>} How many were deleted
 */
export const pruneMessages = async ({ store }, before) => {
  const result = await store.run(
    'DELETE FROM runner_messages WHERE created_at < ?',
    [before]
  );

  return result.changes;
};

/**
 * Whether a request without a person is open or changed within the window.
 * Only runners trigger the separate hold on all jobs queued over MCP.
 *
 * @param {RunnersDeps} deps - The store and clock
 * @param {number} windowMs - How long after the last change it lasts
 * @param {boolean} [runnersOnly] - Only requests that trigger a runner hold
 * @returns {Promise<{ tainted: boolean, requestIds: string[] }>} Whether, and
 * the requests behind it
 */
export const exposure = async (
  { store, clock },
  windowMs,
  runnersOnly = false
) => {
  const rows = await store.all(
    `SELECT id FROM requests WHERE (account_ref LIKE ? ${runnersOnly ? '' : 'OR person_id IS NULL'}) AND (status = 'open' OR updated_at >= ?)
     ORDER BY created_at DESC LIMIT 20`,
    [RUNNER_REF_LIKE, clock.now() - windowMs]
  );
  const requestIds = rows.map(row => String(row.id));

  return { tainted: requestIds.length > 0, requestIds };
};

/**
 * Parks a job that was just queued and files the approval that releases it.
 *
 * @param {RunnersDeps} deps - The store, queue and approvals
 * @param {string} id - The job, inside the transaction that queued it
 * @param {Actor} actor - Who queued it
 * @param {{ requestIds: string[], timeoutSec: number, spawn?:string }} hold - As
 * `holdJob` takes it
 * @returns {Promise<{ job: Job, approvalRef: string }>} The parked job and
 * its approval
 */
const parkForApproval = async (deps, id, actor, hold) => {
  const queued = await deps.queue.park(id, actor);

  const approval = await deps.approvals.create(
    {
      kind: RUNNER_JOB_KIND,
      summary: hold.spawn
        ? `Allow ${hold.spawn} to spawn ${queued.id} "${queued.title}" (${queued.mode}, ${queued.provider}, ${queued.projectId}, from ${queued.baseRef ?? 'the default branch'})? Review the queued prompt before approving.`
        : `Run job ${queued.id} "${queued.title}" (project ${queued.projectId}, ${queued.provider}, ${queued.mode}). ` +
          `Queued by ${actorName(actor.by)} while a remote runner session had a request open, so it may act on that ` +
          "session's words.",
      detail: { jobId: queued.id, requestIds: hold.requestIds },
      requestedBy: actor.by,
      requesterId: actor.principal,
      jobId: queued.id,
      timeoutSec: hold.timeoutSec,
    },
    { system: true }
  );
  const row = await deps.store.get('SELECT metadata FROM jobs WHERE id = ?', [
    queued.id,
  ]);
  const metadata = {
    ...fromJson(row?.metadata, {}),
    parkReason: 'approval',
    runnerHold: { approvalId: approval.id, requestIds: hold.requestIds },
  };

  await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    toJson(metadata),
    queued.id,
  ]);

  const job = await reload(deps, queued.id);

  return { job, approvalRef: approval.ref };
};

/**
 * Queues a job parked behind a system approval, in one transaction so no
 * node can lease it in between.
 *
 * @param {RunnersDeps} deps - The store, transactor, queue and approvals
 * @param {zod.input<typeof enqueueSchema>} input - The job
 * @param {Actor} actor - Who queued it
 * @param {{ requestIds: string[], timeoutSec: number, spawn?:string }} hold - The runner
 * requests behind it and how long the approval stays open
 * @returns {Promise<{ job: Job, approvalRef: string }>} The parked job and
 * its approval
 */
export const holdJob = async (deps, input, actor, hold) => {
  /** @type {{ job: Job, approvalRef: string } | undefined} */
  let held;
  await deps.queue.enqueue(input, actor, async id => {
    held = await parkForApproval(deps, id, actor, hold);
  });

  return /** @type {{ job: Job, approvalRef: string }} */ (held);
};

/**
 * Releases or cancels parked jobs whose runner approval was decided: queued
 * again when approved, cancelled when denied, withdrawn or expired.
 *
 * @param {RunnersDeps} deps - The store, queue and approvals
 * @returns {Promise<{ released: string[], cancelled: string[] }>} The jobs
 */
export const settleHeldJobs = async deps => {
  const rows = await deps.store.all(
    `SELECT id, metadata,
       (SELECT COUNT(*) FROM projects p WHERE p.id = jobs.project_id) AS projects
     FROM jobs WHERE state = 'parked'`
  );
  /** @type {{ released: string[], cancelled: string[] }} */
  const outcome = { released: [], cancelled: [] };

  for (const row of rows) {
    const hold = fromJson(row.metadata, {}).runnerHold;

    if (
      typeof hold?.approvalId !== 'string' ||
      !hold.approvalId ||
      hold.released === true
    ) {
      continue;
    }

    const approval = await deps.approvals
      .get(hold.approvalId)
      .catch(() => null);
    const id = String(row.id);

    if (!approval) {
      continue;
    }

    // A parked job does not keep its project. Releasing it would be refused
    // and leave the jobs after it unsettled.
    const gone = Number(row.projects) === 0;

    if (approval.state === 'approved' && !gone) {
      await deps.queue.resume(
        id,
        { by: approval.decidedBy ?? 'approval' },
        { release: true }
      );
      outcome.released.push(id);
    } else if (approval.state !== 'pending') {
      await deps.queue.cancel(id, {
        by: approval.decidedBy ?? 'approval',
        reason: gone
          ? 'its project was removed'
          : `runner approval ${approval.ref} ${approval.state}`,
      });
      outcome.cancelled.push(id);
    }
  }

  return outcome;
};
