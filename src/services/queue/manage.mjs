import { z } from 'zod';

import { MAX_JOB_ATTEMPTS, PROVIDER_IDS } from '#config/constants.mjs';
import { effort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';

import { QUEUE_LIST_LIMIT, QUEUE_STATES } from '../constants.mjs';
import { checkRequestedBranch } from '../job-branch.mjs';
import { toJob } from '../job-model.mjs';
import { pinReview } from '../merge-policy.mjs';
import {
  inProjects,
  jobSearch,
  parseInput,
  prioritySchema,
  sqlList,
  toJson,
  whereClause,
} from '../utils.mjs';
import { linkWork, inheritContext } from './continuation.mjs';
import { queueCursor } from './cursor.mjs';
import { initialMetadata, jobLabels } from './metadata.mjs';
import { resolveTarget } from './model.mjs';
import { endRank, jobSubject, queuedOrder, reload } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, JobState, QueueDeps } from '../types.d.ts' */

export const enqueueSchema = z.strictObject({
  project: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().min(1).max(200_000),
  kind: z.enum(['agent', 'review']).default('agent'),
  parentId: z.string().min(1).nullable().optional(),
  provider: z.enum(PROVIDER_IDS).optional(),
  model: modelId.nullable().optional(),
  effort,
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
 * Queues a job at the end of its priority. Fields left out come from the
 * swarm settings and the project.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {z.input<typeof enqueueSchema>} input - The job
 * @param {Actor} actor - Who queued it
 * @returns {Promise<Job>} The queued job
 */
export const enqueue = async (deps, input, actor) => {
  const { store, tx } = deps;
  const data = parseInput(enqueueSchema, input, 'job');
  await pinReview(store, data);
  const project = await deps.projects.get(data.project);
  await checkRequestedBranch(project, data.branch, deps.settings);
  const swarm = await deps.settings.get('swarm');
  const id = newId(ID_PREFIX.job);
  const defaults = data.kind === 'review' ? swarm.review : swarm;
  const provider = data.provider ?? defaults.provider ?? swarm.provider;
  const prefs = project.providerOverrides;
  const target = await resolveTarget(deps, prefs, provider, data);
  await tx.run(async () => {
    data.mode ??= data.kind === 'review' ? 'ro' : swarm.defaultMode;
    const sources = await linkWork(deps, project.id, data);

    const now = deps.clock.now();
    const rank = await endRank(deps, data.priority);

    await store.run(
      `INSERT INTO jobs (id, project_id, title, prompt, kind, parent_id, provider, model, effort, node_targets, account_id, mode, base_ref,
         branch, labels, node_affinity, priority, rank, state, attempts, max_attempts, created_by, created_at,
         updated_at, metadata, requester_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        project.id,
        data.title,
        data.prompt,
        data.kind,
        data.parentId ?? null,
        provider,
        target.model,
        target.effort,
        target.targets,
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

export { cancel, park, clear, resume, retry, releaseHold } from './control.mjs';
