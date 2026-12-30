import { actorName } from '#core/actors.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { fromJson, num, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { CLEAR_EVENT_IDS, JOB_ERROR_MAX, QUEUE_STATES } from '../constants.mjs';
import { checkJobs } from '../job-set.mjs';
import { closeObsolete } from '../request-maintenance.mjs';
import { retainUsageLease } from '../usage-lease.mjs';
import { changeAccount } from './account.mjs';
import { lockForResume } from './continuation.mjs';
import { unfinishedWork } from './metadata.mjs';
import { assertReviewActive } from './review-stop.mjs';
import {
  endRank,
  jobSubject,
  lockJob,
  lockProject,
  reload,
  revokeJobTokens,
  unparkedMetadata,
} from './rows.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Actor, Job, QueueDeps, ReleaseOptions, ServiceDeps } from '../types.d.ts' */

/**
 * How a cancelled job ends. A parked one had ended before: it keeps when and
 * why, and the cancel goes beside that.
 *
 * @param {Row} row - The job's row
 * @param {string} reason - Why it is cancelled
 * @param {number} now - The current time
 * @returns {SqlValue[]} Its end time, error and metadata
 */
const cancelledEnd = (row, reason, now) => {
  if (row.state !== 'parked') {
    return [now, reason, row.metadata];
  }
  const metadata = {
    ...fromJson(row.metadata, {}),
    cancelled: { at: now, reason: scrubText(reason, JOB_ERROR_MAX) },
  };
  return [row.finished_at ?? now, row.error ?? reason, toJson(metadata)];
};

/**
 * Cancels a job that has not finished yet.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {Actor & { reason?: string, cascade?:boolean }} actor - Who cancelled it, and why
 * @returns {Promise<Job>} The cancelled job
 */
export const cancel = async (deps, id, actor) => {
  const { store, tx, clock } = deps;

  await tx.run(async () => {
    const row = await lockJob(deps, id);

    if (!QUEUE_STATES.includes(row.state)) {
      throw conflict(`job ${id} is ${row.state} and cannot be cancelled`);
    }

    const now = clock.now();

    if (actor.cascade) {
      const children = await store.all(
        "SELECT j.id FROM jobs j JOIN job_relations r ON j.id=r.job_id WHERE r.related_id=? AND r.relation='parent' AND j.project_id=? AND j.state='queued'",
        [id, row.project_id]
      );
      for (const child of children) {
        await cancel(deps, child.id, actor);
      }
    }
    await retainUsageLease(deps, row);
    await store.run(
      `UPDATE jobs SET state = 'cancelled', finished_at = ?, error = ?, metadata = ?, updated_at = ?, lease_token = NULL,
         lease_expires_at = NULL
       WHERE id = ? AND state = ?`,
      [
        ...cancelledEnd(
          row,
          actor.reason ?? `cancelled by ${actorName(actor.by)}`,
          now
        ),
        now,
        id,
        row.state,
      ]
    );
    await closeObsolete(deps, id);
    await revokeJobTokens(deps, id);
    await tx.append('job.cancelled', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      nodeId: row.lease_node,
      previousState: row.state,
      pid: num(row.pid),
      by: actor.by,
    });
  });

  return reload(deps, id);
};

/**
 * Holds a queued job: it stays out of scheduling (state parked, reason
 * held) until resumed.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {Actor} actor - Who held it
 * @returns {Promise<Job>} The parked job
 */
export const park = async (deps, id, actor) => {
  const { store, tx, clock } = deps;

  await tx.run(async () => {
    const row = await lockJob(deps, id);

    if (row.state !== 'queued') {
      throw conflict(
        `only queued jobs can be parked (job ${id} is ${row.state})`
      );
    }

    const metadata = { ...fromJson(row.metadata, {}), parkReason: 'held' };

    await store.run(
      "UPDATE jobs SET state = 'parked', updated_at = ?, metadata = ? WHERE id = ? AND state = 'queued'",
      [clock.now(), toJson(metadata), id]
    );
    await closeObsolete(deps, id);
    await tx.append('job.parked', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      title: row.title,
      reason: 'held',
      by: actor.by,
    });
  });

  return reload(deps, id);
};

/**
 * Refuses to queue again a job parked behind a remote runner's approval,
 * unless the caller releases it: the approval settling it, or an admin. The
 * orchestrator that queued it may be acting on the runner session's words,
 * so it must not resume or retry the job around the human, before or after a
 * denial.
 *
 * @param {Row} row - The job's row
 * @param {ReleaseOptions} options - Whether the caller may release it
 * @param {string} [by] - Who queues it again
 * @returns {Record<string, unknown>} The metadata to write, with the hold
 * marked released when it was
 * @throws {VespiaryError} `E_FORBIDDEN` for a held job the caller may not
 * release
 */
export const releaseHold = (row, options, by) => {
  const metadata = unparkedMetadata(row, by);
  const hold = /** @type {{ released?: boolean } | undefined} */ (
    metadata.runnerHold
  );

  if (!hold || hold.released === true) {
    return metadata;
  }

  if (!options.release) {
    throw forbidden(
      `job ${row.id} waits for a human to approve a remote runner's work: decide its approval instead`
    );
  }

  return { ...metadata, runnerHold: { ...hold, released: true } };
};

/**
 * Queues a parked or cancelled job again at its old place, with its
 * attempts reset.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {Actor} actor - Who resumed it
 * @param {ReleaseOptions} [options] - Whether the caller may release a job
 * held for a runner approval
 * @returns {Promise<Job>} The queued job
 */
export const resume = async (deps, id, actor, options = {}) => {
  const { store, tx, clock } = deps;

  await tx.run(async () => {
    const row = await lockForResume(deps, id);

    if (row.state !== 'parked' && row.state !== 'cancelled') {
      throw conflict(
        `only parked or cancelled jobs can be resumed (job ${id} is ${row.state})`
      );
    }

    await assertReviewActive(deps, row.kind, row.id);
    await lockProject(deps, row.project_id);
    const metadata = releaseHold(row, options, actor.by);
    await changeAccount(deps, row, metadata, options);
    Object.assign(
      metadata,
      unfinishedWork(row, clock.now(), options.startFresh)
    );

    await store.run(
      `UPDATE jobs SET state = 'queued', attempts = 0, available_at = NULL, error = NULL, started_at = NULL, finished_at = NULL,
         lease_node = NULL, lease_token = NULL, lease_expires_at = NULL, pid = NULL, updated_at = ?, metadata = ?
       WHERE id = ? AND state = ?`,
      [clock.now(), toJson(metadata), id, row.state]
    );
    await tx.append('job.requeued', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      reason: 'resume',
      by: actor.by,
    });
  });

  return reload(deps, id);
};

/**
 * Queues a failed, parked or cancelled job again at the end of its
 * priority, with its attempts and results reset.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {Actor} actor - Who retried it
 * @param {ReleaseOptions & {keepAttempts?:boolean}} [options] - Release permission and attempt policy
 * @returns {Promise<Job>} The queued job
 */
export const retry = async (deps, id, actor, options = {}) => {
  const { store, tx, clock } = deps;

  await tx.run(async () => {
    const row = await lockForResume(deps, id);

    if (!['failed', 'parked', 'cancelled'].includes(row.state)) {
      throw conflict(
        `only failed, parked or cancelled jobs can be retried (job ${id} is ${row.state})`
      );
    }

    await assertReviewActive(deps, row.kind, row.id);
    await lockProject(deps, row.project_id);
    const metadata = releaseHold(row, options, actor.by);
    await changeAccount(deps, row, metadata, options);
    Object.assign(
      metadata,
      unfinishedWork(row, clock.now(), options.startFresh)
    );
    const rank = await endRank(deps, Number(row.priority));

    await store.run(
      `UPDATE jobs SET state = 'queued', attempts = ?, rank = ?, available_at = NULL, error = NULL, exit_code = NULL, failure_kind = NULL,
         result_summary = NULL, started_at = NULL, finished_at = NULL, lease_node = NULL, lease_token = NULL,
         lease_expires_at = NULL, pid = NULL, updated_at = ?, metadata = ?
       WHERE id = ? AND state = ?`,
      [
        options.keepAttempts ? row.attempts : 0,
        rank,
        clock.now(),
        toJson(metadata),
        id,
        row.state,
      ]
    );
    await tx.append('job.requeued', jobSubject(row), {
      jobId: id,
      projectId: row.project_id,
      reason: 'retry',
      by: actor.by,
    });
  });

  return reload(deps, id);
};

/**
 * Cancels every queued (or parked) job, optionally of one project.
 *
 * @param {QueueDeps} deps - The store, transactor, clock and projects
 * @param {{ project?: string, expected?: string, state?: 'queued' | 'parked' }} filter - The
 * state to clear (default queued) and a project
 * @param {Actor} actor - Who cleared the queue
 * @param {{ idOnly?: boolean }} [options] - Require a resolved project id
 * @returns {Promise<{ cancelled: number, ids: string[] }>} The cancelled
 * jobs
 */
export const clear = async (deps, filter, actor, options) => {
  const { store, tx, clock } = deps;
  const state = filter.state ?? 'queued';

  if (state !== 'queued' && state !== 'parked') {
    throw invalid('clear only applies to queued or parked jobs');
  }

  let project = null;

  if (filter.project) {
    project = await deps.projects.get(filter.project, options);
  }

  return tx.run(async () => {
    const rows = await store.all(
      `SELECT id, state, finished_at, error, metadata FROM jobs WHERE state = ?${project ? ' AND project_id = ?' : ''}${forUpdate(store)}`,
      project ? [state, project.id] : [state]
    );
    const now = clock.now();
    const ids = rows.map(row => /** @type {string} */ (row.id));

    checkJobs(ids, filter.expected);
    for (const row of rows) {
      await store.run(
        "UPDATE jobs SET state = 'cancelled', finished_at = ?, error = ?, metadata = ?, updated_at = ? WHERE id = ? AND state = ?",
        [
          ...cancelledEnd(row, `queue cleared by ${actorName(actor.by)}`, now),
          now,
          row.id,
          state,
        ]
      );
      await closeObsolete(deps, row.id);
    }

    await tx.append('queue.cleared', null, {
      count: ids.length,
      state,
      projectId: project?.id ?? null,
      ids: ids.slice(0, CLEAR_EVENT_IDS),
      by: actor.by,
    });

    return { cancelled: ids.length, ids };
  });
};
