import { z } from 'zod';

import {
  GPU_LABEL,
  MAX_JOB_ATTEMPTS,
  PROVIDER_IDS,
} from '#config/constants.mjs';
import { modelId } from '#config/fields.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import {
  CLEAR_EVENT_IDS,
  QUEUE_LIST_LIMIT,
  QUEUE_STATES,
} from '../constants.mjs';
import { checkRequestedBranch } from '../job-branch.mjs';
import { toJob } from '../job-model.mjs';
import { checkJobs } from '../job-set.mjs';
import { pinReview } from '../merge-policy.mjs';
import {
  forUpdate,
  fromJson,
  inProjects,
  jobSearch,
  num,
  parseInput,
  prioritySchema,
  sqlList,
  toJson,
  whereClause,
} from '../utils.mjs';
import { linkWork, inheritContext } from './continuation.mjs';
import { queueCursor } from './cursor.mjs';
import { initialMetadata } from './metadata.mjs';
import { defaultModel } from './model.mjs';
import {
  endRank,
  jobSubject,
  lockJob,
  queuedOrder,
  reload,
  unparkedMetadata,
} from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, JobState, QueueDeps, ReleaseOptions } from '../types.d.ts' */

export const enqueueSchema = z.strictObject({
  project: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().min(1).max(200_000),
  kind: z.enum(['agent', 'review']).default('agent'),
  parentId: z.string().min(1).nullable().optional(),
  provider: z.enum(PROVIDER_IDS).optional(),
  model: modelId.nullable().optional(),
  accountId: z.string().min(1).nullable().optional(),
  mode: z.enum(['rw', 'ro']).optional(),
  baseRef: z.string().min(1).max(200).nullable().optional(),
  branch: z
    .string()
    .min(1)
    .max(200)
    .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/)
    .nullable()
    .optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).default([]),
  // Shorthand for the GPU label: the job runs on a node labelled gpu, one
  // GPU job at a time by default, and its agent learns how to give its
  // containers the GPU.
  gpu: z.boolean().optional(),
  nodeAffinity: z.string().min(1).nullable().optional(),
  priority: prioritySchema.default(0),
  maxAttempts: z.number().int().min(1).max(MAX_JOB_ATTEMPTS).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

/**
 * The labels a job needs: its own, its project's, and the GPU label when it
 * asked for the GPU.
 *
 * @param {{ labels: string[], gpu?: boolean }} data - The job's input
 * @param {string[]} projectLabels - Its project's labels
 * @returns {string[]} The labels, each once
 */
const jobLabels = (data, projectLabels) => [
  ...new Set([
    ...data.labels,
    ...projectLabels,
    ...(data.gpu ? [GPU_LABEL] : []),
  ]),
];

/**
 * Queues a job at the end of its priority. Fields left out come from the
 * swarm settings and the project.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {z.input<typeof enqueueSchema>} input - The job
 * @param {Actor} actor - Who queued it
 * @returns {Promise<Job>} The queued job
 */
export const enqueue = async (deps, input, actor) => {
  const { store, tx, clock } = deps;
  const data = parseInput(enqueueSchema, input, 'job');
  await pinReview(store, data);
  const project = await deps.projects.get(data.project);
  await checkRequestedBranch(project, data.branch, deps.settings);
  const swarm = await deps.settings.get('swarm');
  const id = newId(ID_PREFIX.job);
  const kindProvider =
    data.kind === 'review' ? swarm.review.provider : undefined;
  const provider = data.provider ?? kindProvider ?? swarm.provider;

  if (data.model === undefined) {
    data.model = await defaultModel(deps, project.providerOverrides, provider);
  }
  await tx.run(async () => {
    data.mode ??= data.kind === 'review' ? 'ro' : swarm.defaultMode;
    const sources = await linkWork(deps, project.id, data);

    const now = clock.now();
    const rank = await endRank(deps, data.priority);

    await store.run(
      `INSERT INTO jobs (id, project_id, title, prompt, kind, parent_id, provider, model, account_id, mode, base_ref,
         branch, labels, node_affinity, priority, rank, state, attempts, max_attempts, created_by, created_at,
         updated_at, metadata, requester_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        project.id,
        data.title,
        data.prompt,
        data.kind,
        data.parentId ?? null,
        provider,
        data.model ?? null,
        data.accountId ?? null,
        data.mode,
        data.baseRef ?? project.defaultBranch,
        data.branch ?? null,
        toJson(jobLabels(data, project.labels)),
        data.nodeAffinity ?? null,
        data.priority,
        rank,
        data.maxAttempts ?? swarm.maxAttempts,
        actor.by,
        now,
        now,
        toJson(initialMetadata(data.metadata)),
        actor.personId ?? null,
      ]
    );
    await inheritContext(deps, id, sources);
    await tx.append('job.queued', jobSubject({ id }), {
      jobId: id,
      projectId: project.id,
      title: data.title,
      priority: data.priority,
      by: actor.by,
    });
  });

  return reload(deps, id);
};

/**
 * @typedef {{ state?: JobState | JobState[], project?: string, projectIds?: readonly string[] | null, q?: string, after?:string, limit?:number }} QueueFilters
 */

/**
 * Reads the default scheduling snapshot for internal callers.
 * @param {QueueDeps} deps - Queue services
 * @param {QueueFilters} [query] - Scope and filters
 * @returns {Promise<(Job & { position?: number })[]>} Matching jobs
 */
export const list = async (deps, query = {}) => {
  const result = await page(deps, query);
  return result.jobs;
};

/**
 * The queue view: jobs a node holds first, then queued jobs in scheduling
 * order, then parked ones; queued jobs carry their 1-based position. With
 * `projectIds` it is the queue of those projects alone, positions included,
 * so it tells nothing of the jobs of others. A search keeps the positions
 * the jobs have in the whole queue.
 *
 * @param {QueueDeps} deps - The store and projects
 * @param {QueueFilters} [query] - Filters and last job seen in scheduling order
 * @returns A page and counts for actions covering the entire selection
 */
export const page = async (deps, query = {}) => {
  const states =
    query.state === undefined ? [...QUEUE_STATES] : [query.state].flat();
  let projectId = null;

  if (query.project) {
    const project = await deps.projects.get(query.project);

    projectId = project.id;
  }

  const { where, params } = whereClause([
    [`state IN ${sqlList(states)}`, ...states],
    projectId && ['project_id = ?', projectId],
    inProjects('project_id', query.projectIds),
    jobSearch(query.q),
  ]);
  const limit = query.limit ?? QUEUE_LIST_LIMIT;
  const { key, encode } = queueCursor(query, states, projectId);
  // Count the whole selection before seeking past the saved scheduling key.
  const rows = await deps.store.all(
    `WITH ranked AS (
       SELECT id, CASE state WHEN 'queued' THEN 1 WHEN 'parked' THEN 2 ELSE 0 END AS bucket,
         COUNT(*) OVER () AS matched,
         SUM(CASE WHEN state = ? THEN 1 ELSE 0 END) OVER () AS waiting
       FROM jobs ${where}
     )
     SELECT jobs.*, ranked.matched, ranked.waiting, ranked.bucket
     FROM ranked JOIN jobs ON jobs.id = ranked.id
     ${key.length ? 'WHERE (bucket, -priority, rank, created_at, jobs.id) > (?, ?, ?, ?, ?)' : ''}
     ORDER BY bucket, priority DESC, rank, created_at, jobs.id LIMIT ?`,
    [
      query.state === 'parked' ? 'parked' : 'queued',
      ...params,
      ...key,
      limit + 1,
    ]
  );
  const more = rows.length > limit;
  if (more) {
    rows.pop();
  }
  const jobs = await positioned(deps, rows, query);
  const last = rows.at(-1);
  return {
    jobs,
    total: Number(rows[0]?.matched ?? 0),
    waiting: Number(rows[0]?.waiting ?? 0),
    next: last && more ? encode(last) : null,
  };
};

/**
 * Positions use the whole visible queue, even when a search narrows a page.
 * @param {QueueDeps} deps - Queue services
 * @param {Row[]} rows - One page
 * @param {QueueFilters} query - Caller scope
 * @returns {Promise<(Job & { position?: number })[]>} Ranked jobs
 */
const positioned = async (deps, rows, query) => {
  const allQueued = await queuedOrder(deps);
  const queued = query.projectIds
    ? allQueued.filter(row =>
        query.projectIds?.includes(/** @type {string} */ (row.project_id))
      )
    : allQueued;
  const order = new Map(queued.map((row, index) => [row.id, index + 1]));

  return rows.map(row => {
    const job = toJob(row);
    const position = order.get(job.id);

    return position === undefined ? job : { ...job, position };
  });
};

/**
 * Cancels a job that has not finished yet.
 *
 * @param {QueueDeps} deps - The store, transactor and clock
 * @param {string} id - The job id
 * @param {Actor & { reason?: string }} actor - Who cancelled it, and why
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

    await store.run(
      `UPDATE jobs SET state = 'cancelled', finished_at = ?, updated_at = ?, error = ?, lease_token = NULL,
         lease_expires_at = NULL
       WHERE id = ? AND state = ?`,
      [now, now, actor.reason ?? `cancelled by ${actor.by}`, id, row.state]
    );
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
 * @returns {Record<string, unknown>} The metadata to write, with the hold
 * marked released when it was
 * @throws {VespiaryError} `E_FORBIDDEN` for a held job the caller may not
 * release
 */
export const releaseHold = (row, options) => {
  const metadata = unparkedMetadata(row);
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
    const row = await lockJob(deps, id);

    if (row.state !== 'parked' && row.state !== 'cancelled') {
      throw conflict(
        `only parked or cancelled jobs can be resumed (job ${id} is ${row.state})`
      );
    }

    const metadata = releaseHold(row, options);

    await store.run(
      `UPDATE jobs SET state = 'queued', attempts = 0, available_at = NULL, error = NULL, finished_at = NULL,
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
 * @param {ReleaseOptions} [options] - Whether the caller may release a job
 * held for a runner approval
 * @returns {Promise<Job>} The queued job
 */
export const retry = async (deps, id, actor, options = {}) => {
  const { store, tx, clock } = deps;

  await tx.run(async () => {
    const row = await lockJob(deps, id);

    if (!['failed', 'parked', 'cancelled'].includes(row.state)) {
      throw conflict(
        `only failed, parked or cancelled jobs can be retried (job ${id} is ${row.state})`
      );
    }

    const metadata = releaseHold(row, options);
    const rank = await endRank(deps, Number(row.priority));

    await store.run(
      `UPDATE jobs SET state = 'queued', attempts = 0, rank = ?, available_at = NULL, error = NULL, exit_code = NULL,
         result_summary = NULL, started_at = NULL, finished_at = NULL, lease_node = NULL, lease_token = NULL,
         lease_expires_at = NULL, pid = NULL, updated_at = ?, metadata = ?
       WHERE id = ? AND state = ?`,
      [rank, clock.now(), toJson(metadata), id, row.state]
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
      `SELECT id FROM jobs WHERE state = ?${project ? ' AND project_id = ?' : ''}${forUpdate(store)}`,
      project ? [state, project.id] : [state]
    );
    const now = clock.now();
    const ids = rows.map(row => /** @type {string} */ (row.id));

    checkJobs(ids, filter.expected);
    for (const jobId of ids) {
      await store.run(
        "UPDATE jobs SET state = 'cancelled', finished_at = ?, updated_at = ?, error = ? WHERE id = ? AND state = ?",
        [now, now, `queue cleared by ${actor.by}`, jobId, state]
      );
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
