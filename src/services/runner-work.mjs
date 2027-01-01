import { z } from 'zod';

import { actorName } from '#core/actors.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { RUNNER_JOB_KIND } from './constants.mjs';
import {
  addWait,
  closeWait,
  eachAlone,
  reconcileWaits,
  withWaits,
} from './queue/job-waits.mjs';
import { lockSeriesJob, reload } from './queue/rows.mjs';

/** @import { z as zod } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { RunnerMessage } from '#runners/types.d.ts' */
/** @import { enqueueSchema } from './queue/enqueue.mjs' */
/** @import { Actor, Approval, Job, RunnersDeps } from './types.d.ts' */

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
  };

  await deps.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    toJson(metadata),
    queued.id,
  ]);
  await addWait(deps, queued.id, {
    kind: 'runner',
    ref: approval.id,
    requestIds: hold.requestIds,
  });

  const job = await reload(deps, queued.id);
  await withWaits(deps.store, [job]);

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
 * The approval a runner wait names, when it is one filed for that job. An old
 * or copied hold must not be freed by the yes to something else.
 *
 * @param {RunnersDeps} deps - The approvals
 * @param {string} jobId - The job that waits
 * @param {string} ref - The approval the wait names
 * @returns {Promise<Approval | null>} The approval, or null
 */
const ownApproval = async (deps, jobId, ref) => {
  try {
    const approval = await deps.approvals.get(ref);

    return approval.kind === RUNNER_JOB_KIND && approval.jobId === jobId
      ? approval
      : null;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }

    return null;
  }
};

/**
 * Whether a parked job no longer keeps its project. Releasing it would be
 * refused.
 *
 * @param {RunnersDeps} deps - The store
 * @param {Row} job - The job
 * @returns {Promise<boolean>} True when the project was removed
 */
const projectGone = async ({ store }, job) => {
  const project = await store.get('SELECT id FROM projects WHERE id = ?', [
    job.project_id,
  ]);

  return !project;
};

/**
 * Closes the wait of a yes, and queues the job once nothing else holds it.
 *
 * @param {RunnersDeps} deps - The queue
 * @param {Row} job - The locked job
 * @param {string} ref - The approval the wait names
 * @param {string} by - Who approved
 * @returns {Promise<'released' | null>} Whether the job was queued
 */
const release = async (deps, job, ref, by) => {
  const open = await closeWait(deps, job.id, { kind: 'runner', ref }, by);
  const parkReason = fromJson(job.metadata, {}).parkReason;

  if (open.length || job.state !== 'parked' || parkReason === 'held') {
    return null;
  }

  await deps.queue.resume(job.id, { by });

  return 'released';
};

/**
 * What a decided runner approval does to the job that waits for it, in one
 * transaction, so that no node leases the job half way.
 *
 * @param {RunnersDeps} deps - The store, transactor, queue and approvals
 * @param {Row} wait - The job and the approval the open wait names
 * @returns {Promise<'released' | 'cancelled' | null>} What happened to the job
 */
const settleWait = (deps, { job_id: jobId, ref }) =>
  deps.tx.run(async () => {
    // `resume` locks the review loop, which comes before its members.
    const job = await lockSeriesJob(deps, jobId);
    const open = await deps.store.get(
      "SELECT 1 AS one FROM job_waits WHERE job_id = ? AND kind = 'runner' AND ref = ? AND done_at IS NULL",
      [jobId, ref]
    );

    if (!open || !['parked', 'queued'].includes(job.state)) {
      return null;
    }

    const approval = await ownApproval(deps, jobId, ref);

    if (!approval || approval.state === 'pending') {
      return null;
    }

    const gone = await projectGone(deps, job);
    const by = approval.decidedBy ?? 'approval';
    const { ok, reason } = deps.approvals.answerStands(approval);

    if (ok && !gone) {
      return release(deps, job, ref, by);
    }

    const denied =
      approval.state === 'approved'
        ? reason
        : `runner approval ${approval.ref} ${approval.state}`;
    await deps.queue.cancel(jobId, {
      by,
      reason: gone ? 'its project was removed' : denied,
    });

    return 'cancelled';
  });

/**
 * @param {RunnersDeps} deps - The log
 * @param {{ id: string, error: unknown }[]} failed - The jobs a sweep left
 * @returns {void}
 */
const warnUnsettled = (deps, failed) => {
  for (const { id, error } of failed) {
    deps.log.warn({ err: error, jobId: id }, 'settling a held job failed');
  }
};

/**
 * Brings the waits in line with what an older member did. A member that does
 * not lead runs this too: an older one that leads keeps none of them.
 *
 * @param {RunnersDeps} deps - The store, transactor and clock
 * @returns {Promise<void>}
 */
export const repairHeldJobs = async deps => {
  const failed = await reconcileWaits(deps);
  warnUnsettled(deps, failed);
};

/**
 * Releases or cancels jobs whose runner approval was decided: queued again when
 * approved and nothing else holds them, cancelled when denied, withdrawn or
 * expired.
 *
 * @param {RunnersDeps} deps - The store, queue and approvals
 * @returns {Promise<{ released: string[], cancelled: string[] }>} The jobs
 */
export const settleHeldJobs = async deps => {
  const unreconciled = await reconcileWaits(deps);
  const waits = await deps.store.all(
    `SELECT w.job_id, w.ref FROM job_waits w JOIN jobs j ON j.id = w.job_id
      WHERE w.done_at IS NULL AND w.kind = 'runner' AND j.state IN ('parked', 'queued')
      ORDER BY w.created_at, w.ref`
  );
  /** @type {{ released: string[], cancelled: string[] }} */
  const outcome = { released: [], cancelled: [] };
  const unsettled = await eachAlone(waits, async wait => {
    const done = await settleWait(deps, wait);

    if (done) {
      outcome[done].push(String(wait.job_id));
    }
  });

  warnUnsettled(deps, [...unreconciled, ...unsettled]);

  return outcome;
};
