import { z } from 'zod';

import { MAX_JOB_ATTEMPTS, PROVIDER_IDS } from '#config/constants.mjs';
import { effort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';

import { JOB_PROMPT_MAX } from '../constants.mjs';
import { checkRequestedBranch } from '../job-branch.mjs';
import { pinReview } from '../merge-policy.mjs';
import { startReview } from '../review/completion.mjs';
import { parseInput, prioritySchema, toJson } from '../utils.mjs';
import { linkWork, inheritContext, rerunSource } from './continuation.mjs';
import { initialMetadata, jobLabels } from './metadata.mjs';
import { resolveTarget } from './model.mjs';
import { prepareSpawn, recordRelations } from './relations.mjs';
import { endRank, jobSubject, reload } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Job, JobState, QueueDeps } from '../types.d.ts' */

export const enqueueSchema = z.strictObject({
  project: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().min(1).max(JOB_PROMPT_MAX),
  kind: z.enum(['agent', 'review']).default('agent'),
  parent: z.string().min(1).optional(),
  followUpOf: z.string().min(1).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  dependsOn: z.array(z.string().min(1)).max(32).default([]),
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

const INSERT_JOB = `INSERT INTO jobs (id, project_id, title, prompt, kind, parent_id, provider, model, effort, node_targets, account_id, mode, base_ref,
         branch, labels, node_affinity, priority, rank, state, attempts, max_attempts, created_by, created_at,
         updated_at, metadata, requester_id, review_series_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Queues a job at the end of its priority. Fields left out come from the
 * swarm settings and the project.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {z.input<typeof enqueueSchema> & { [rerunSource]?: string }} input - The job
 * @param {Actor} actor - Who queued it
 * @returns {Promise<Job>} The queued job
 */
export const enqueue = async (deps, input, actor) => {
  const { store, tx } = deps;
  const data = parseInput(enqueueSchema, input, 'job');
  const { project, swarm, provider, target, mode } = await prepare(deps, data);
  const id = newId(ID_PREFIX.job);
  const managed = ['review-autopilot', 'review-triage'].includes(actor.by);
  await tx.run(async () => {
    data.mode = mode;
    const linked = await linkWork(deps, project.id, data, {
      managed,
      rerunId: input[rerunSource],
    });
    await prepareSpawn(deps, project, data);
    const now = deps.clock.now();
    const rank = await endRank(deps, data.priority);

    await store.run(INSERT_JOB, [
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
      toJson(data.labels),
      data.nodeAffinity ?? null,
      data.priority,
      rank,
      data.maxAttempts ?? swarm.maxAttempts,
      actor.by,
      now,
      now,
      toJson(initialMetadata(data.metadata)),
      actor.personId ?? null,
      linked.reviewSeries,
    ]);
    await lineage(deps, data, { id, project, actor, managed }, linked.sources);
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
 * @param {QueueDeps} deps - Services
 * @param {z.output<typeof enqueueSchema>} data - Validated input */
async function prepare(deps, data) {
  await pinReview(deps.store, data);
  const project = await deps.projects.get(data.project);
  await checkRequestedBranch(project, data.branch, deps.settings);
  const swarm = await deps.settings.get('swarm');
  const defaults = data.kind === 'review' ? swarm.review : swarm;
  const provider = data.provider ?? defaults.provider ?? swarm.provider;
  const prefs = project.providerOverrides;
  data.labels = jobLabels(data, project.labels);
  const mode = data.mode ?? (data.kind === 'review' ? 'ro' : swarm.defaultMode);
  const target = await resolveTarget(deps, prefs, provider, {
    ...data,
    job: { kind: data.kind, mode },
  });
  return { project, swarm, provider, target, mode };
}

export { cancel, park, clear, resume, retry, releaseHold } from './control.mjs';

/** @param {QueueDeps} deps - Transaction
 * @param {z.output<typeof enqueueSchema>} data - Work
 * @param {{id:string,project:import('../types.d.ts').Project,actor:Actor,managed:boolean}} created - Job
 * @param {Set<unknown>} sources - Personal context sources */
async function lineage(deps, data, { id, project, actor, managed }, sources) {
  await recordRelations(deps, data, id, {
    project: project.id,
    actor: actor.by,
  });
  if (data.parent || data.followUpOf) {
    sources.add(data.parent ?? data.followUpOf);
  }
  await startReview(deps, id, data, managed);
  await inheritContext(deps, id, sources);
}
