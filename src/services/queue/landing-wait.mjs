/**
 * A job queued with `startAfter: 'landed'` waits until the work of each job in
 * its `dependsOn` is on the target branch, so that it starts from the new
 * state. Meanwhile its `followup_wait_for` names no job, so no member of the
 * cluster leases it, an older one neither.
 */

import { invalid } from '#core/errors.mjs';
import { branchName } from '#git/branches/work-target.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { workStates } from '../review/followup-work.mjs';
import { keptBase } from '../work-base.mjs';
import { eachAlone, syncSentinel } from './job-waits.mjs';
import { jobSubject, lockJob } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Project, QueueDeps, ServiceDeps } from '../types.d.ts' */
/** @typedef {{ ready: boolean, lost?: string }} Verdict */

export const LANDING = '*landing';

/**
 * @param {Project} project - Repository
 * @param {string | null | undefined} ref - A base as a job records it
 * @returns {string} The branch it means
 */
const branchOf = (project, ref) =>
  branchName(!ref || ref === 'HEAD' ? (project.defaultBranch ?? '') : ref);

/**
 * @param {QueueDeps} deps - The store
 * @param {Project} project - Repository
 * @param {string} id - A job to wait for
 * @returns {Promise<string | null | undefined>} The base branch its work is for
 */
const targetBase = async (deps, project, id) => {
  const row = await deps.store.get(
    'SELECT kind FROM jobs WHERE id = ? AND project_id = ?',
    [id, project.id]
  );

  if (row?.kind !== 'agent') {
    throw invalid(
      `Job ${id} is not a job of this project whose work can land, so nothing can wait for it`
    );
  }

  return keptBase(deps, project, id, false);
};

/**
 * Checks a job that is to wait for a landing, and gives it the base branch of
 * the work it waits for unless it names that branch itself. A job made from
 * another one keeps the branch of that one.
 *
 * @param {QueueDeps} deps - The transaction that queues the job
 * @param {Project} project - Repository
 * @param {{ startAfter?: 'landed', kind: string, dependsOn: string[], baseRef?: string | null, parent?: string, followUpOf?: string }} data - The new job
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_INVALID` when it cannot wait for those jobs
 */
export const keepLandingBase = async (deps, project, data) => {
  if (!data.startAfter) {
    return;
  }

  if (data.kind !== 'agent' || !data.dependsOn.length) {
    throw invalid(
      'startAfter is for an agent job that names the jobs to wait for in dependsOn'
    );
  }

  const own = data.parent ?? data.followUpOf;

  for (const id of data.dependsOn) {
    const base = await targetBase(deps, project, id);

    // Or a worker could pick its sub-job's branch by naming what to wait for.
    if (!own) {
      data.baseRef ??= base || project.defaultBranch;
    }

    if (branchOf(project, data.baseRef) !== branchOf(project, base)) {
      throw invalid(
        `Job ${id} is for the branch ${branchOf(project, base) || 'of the project'}. A job can only wait for work on its own base branch.`
      );
    }
  }
};

/**
 * @param {QueueDeps} deps - The transaction that queued the job
 * @param {string} id - The new job
 * @param {{ startAfter?: 'landed' }} data - What it asked for
 * @returns {Promise<void>}
 */
export const holdForLanding = async ({ store }, id, { startAfter }) => {
  if (startAfter) {
    await store.run('UPDATE jobs SET followup_wait_for = ? WHERE id = ?', [
      LANDING,
      id,
    ]);
  }
};

/**
 * Queuing a cancelled job again ends its wait: that is how a person starts it
 * without the landing.
 *
 * @param {ServiceDeps} deps - The transaction that queues it again
 * @param {Row} row - The locked job
 * @param {Record<string, unknown>} metadata - What is about to be saved
 * @returns {Promise<void>}
 */
export const dropLandingWait = async ({ store }, row, metadata) => {
  if (row.state !== 'cancelled' || row.followup_wait_for !== LANDING) {
    return;
  }

  delete metadata.startAfter;
  await store.run('UPDATE jobs SET followup_wait_for = NULL WHERE id = ?', [
    row.id,
  ]);
};

/**
 * @param {QueueDeps} deps - The store
 * @param {string} id - A job
 * @returns {Promise<string | undefined>} What it still waits for before it can
 * start, if that is a landing
 */
export const landingWait = async ({ store }, id) => {
  const rows = await store.all(
    `SELECT t.title FROM jobs j
       JOIN job_relations r ON r.job_id = j.id AND r.relation = 'dependsOn'
       LEFT JOIN jobs t ON t.id = r.related_id
      WHERE j.id = ? AND j.state = 'queued' AND j.followup_wait_for = ?
      ORDER BY t.created_at, t.id`,
    [id, LANDING]
  );

  if (!rows.length) {
    return;
  }

  const titles = rows.flatMap(row => (row.title ? [`“${row.title}”`] : []));

  return `${titles.join(', ') || 'other work'} to land`;
};

/**
 * @param {QueueDeps} deps - The store
 * @returns {Promise<number>} The queued jobs that wait for a landing
 */
export const landingWaiting = async ({ store }) => {
  const row = await store.get(
    "SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' AND followup_wait_for = ?",
    [LANDING]
  );

  return Number(row?.n);
};

/**
 * @param {Row[]} targets - What one job waits for
 * @param {Awaited<ReturnType<typeof workStates>>} works - What became of them
 * @returns {Verdict} Whether it may start, or why it never will by itself
 */
const judge = (targets, works) => {
  let ready = true;

  for (const { related_id: id, target, root } of targets) {
    const work = target ? works.get(root) : undefined;

    if (!work) {
      return {
        ready: false,
        lost: `The job it waits for was deleted: ${id}`,
      };
    }

    // Its review may have been stopped for just that: there was nothing to see.
    if (work.nothing) {
      continue;
    }

    if (work.state === 'ended') {
      return {
        ready: false,
        lost: `The work it waits for will not land (${id}): ${work.reason}`,
      };
    }

    ready &&= work.state === 'landed';
  }

  return { ready };
};

/**
 * @param {QueueDeps} deps - Transaction
 * @param {Row} row - The locked job
 * @returns {Promise<void>}
 */
const release = async (deps, row) => {
  await deps.store.run(
    'UPDATE jobs SET followup_wait_for = NULL, updated_at = ? WHERE id = ?',
    [deps.clock.now(), row.id]
  );
  await syncSentinel(deps, row.id);
  await deps.tx.append('job.updated', jobSubject(row), {
    jobId: row.id,
    projectId: row.project_id,
  });
};

/**
 * Parks a job whose wait cannot end by itself. It keeps the wait, so resuming
 * it looks again.
 *
 * @param {QueueDeps} deps - Transaction
 * @param {Row} row - The locked job
 * @param {string} reason - Why
 * @returns {Promise<void>}
 */
const park = async (deps, row, reason) => {
  const metadata = { ...fromJson(row.metadata, {}), parkReason: reason };

  await deps.store.run(
    "UPDATE jobs SET state = 'parked', error = ?, metadata = ?, updated_at = ? WHERE id = ?",
    [reason, toJson(metadata), deps.clock.now(), row.id]
  );
  await deps.tx.append('job.parked', jobSubject(row), {
    jobId: row.id,
    projectId: row.project_id,
    title: row.title,
    reason,
    by: 'scheduler',
  });
};

/**
 * @param {QueueDeps} deps - The store and transactor
 * @param {string} id - A job that waited
 * @param {Verdict} verdict - What became of the work it waited for
 * @returns {Promise<void>}
 */
const settle = (deps, id, { lost }) =>
  deps.tx.run(async () => {
    const row = await lockJob(deps, id);

    if (row.state !== 'queued' || row.followup_wait_for !== LANDING) {
      return;
    }

    if (lost) {
      await park(deps, row, lost);
    } else {
      await release(deps, row);
    }
  });

/**
 * Starts the jobs whose wait is over, and parks those whose work will not
 * land. Work that changed nothing counts as landed.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @returns {Promise<{ id: string, error: unknown }[]>} The jobs it failed for
 */
export const releaseLanded = async deps => {
  const rows = await deps.store.all(
    `SELECT j.id AS job_id, r.related_id, t.id AS target,
            COALESCE(t.review_root, t.id) AS root
       FROM jobs j
       JOIN job_relations r ON r.job_id = j.id AND r.relation = 'dependsOn'
       LEFT JOIN jobs t ON t.id = r.related_id
      WHERE j.state = 'queued' AND j.followup_wait_for = ?`,
    [LANDING]
  );

  if (!rows.length) {
    return [];
  }

  const roots = rows.flatMap(row => (row.target ? [String(row.root)] : []));
  const works = await workStates(deps, [...new Set(roots)]);
  const over = [...Map.groupBy(rows, row => row.job_id)]
    .map(([id, targets]) => ({ job_id: id, verdict: judge(targets, works) }))
    .filter(({ verdict }) => verdict.ready || verdict.lost);

  return eachAlone(over, item =>
    settle(deps, String(item.job_id), item.verdict)
  );
};
