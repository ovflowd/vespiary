import { z } from 'zod';

import { MAX_JOB_ATTEMPTS, PROVIDER_IDS } from '#config/constants.mjs';
import { effort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { toJson } from '#store/columns.mjs';

import { ISSUE_REQUESTS_NAMESPACE, JOB_PROMPT_MAX } from '../constants.mjs';
import { prioritySchema } from '../input-schemas.mjs';
import { linkInput } from '../issues/references.mjs';
import {
  allowsJobBranch,
  checkRequestedBranch,
  projectJobBranches,
  publishableBranch,
} from '../job-branch.mjs';
import { setValue } from '../kv.mjs';
import { pinReview } from '../merge-policy.mjs';
import { pushesBranches } from '../project-model.mjs';
import { readableProjects, seesProject } from '../read-scope.mjs';
import { startReview } from '../review/completion.mjs';
import { accountTarget } from './account.mjs';
import { linkWork, inheritContext, rerunSource } from './continuation.mjs';
import { initialMetadata, jobLabels } from './metadata.mjs';
import { reviewRefusalTargets } from './refusal-targets.mjs';
import { prepareSpawn, recordRelations } from './relations.mjs';
import { endRank, jobSubject, reload } from './rows.mjs';
import { independentReview, selectProvider } from './selection.mjs';

/** @import { refusedTargets } from './refusal-targets.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import {JobLinks} from '../issues/types.d.ts' */
/** @import { Actor, Job, JobState, Project, QueueDeps } from '../types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */

export const rerunLinks = Symbol('rerunLinks');

/** @typedef {z.input<typeof enqueueSchema> & {[rerunSource]?: string, [rerunLinks]?: JobLinks, [independentReview]?: boolean, [reviewRefusalTargets]?: ReturnType<typeof refusedTargets>}} EnqueueInput */

export const enqueueSchema = z.strictObject({
  project: z.string().min(1),
  links: linkInput.optional(),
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
  accountFailover: z.boolean().optional(),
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

const INSERT_JOB = `INSERT INTO jobs (id, project_id, title, prompt, kind, parent_id, provider, model, effort, node_targets, account_id, mode, base_ref, enqueue_default,
         branch, labels, node_affinity, priority, rank, state, attempts, max_attempts, created_by, created_at,
         updated_at, metadata, requester_id, review_series_id, issue_links, automatic_provider)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Resolve the provider after the continuation has selected its node.
 * @param {QueueDeps} deps - Services
 * @param {z.output<typeof enqueueSchema>} data - Job
 * @param {Actor} actor - Creator
 * @param {Parameters<typeof selectProvider>[3] & {id:string}} options - Publication owner and routing
 * @returns {ReturnType<typeof selectProvider>} Model choices
 */
async function jobTarget(deps, data, actor, { id, ...options }) {
  const { project, mode } = options;
  if (
    mode === 'rw' &&
    data.branch &&
    !publishableBranch(id, data.branch, data.branch) &&
    !(
      project.defaultBranch &&
      allowsJobBranch(data.branch, projectJobBranches(project))
    )
  ) {
    // A standalone primary can also lease to satellites. Every cluster
    // worker publishes Git projects even if automatic pushing is off.
    const worker = await deps.store.get(
      "SELECT role FROM nodes WHERE role IN ('member','satellite') LIMIT 1"
    );
    if (pushesBranches(project, worker?.role ?? 'standalone')) {
      throw invalid(
        'Cannot push a non-job branch. Omit --branch to use a generated job branch.'
      );
    }
  }
  await prepareSpawn(deps, project, data, actor.by);
  return selectProvider(deps, data, actor, options);
}

/**
 * Queues a job at the end of its priority. Fields left out come from the
 * swarm settings and the project.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {EnqueueInput} input - The job
 * @param {Actor} actor - Who queued it
 * @returns {Promise<Job>} The queued job
 */
export const enqueue = async (deps, input, actor) => {
  const data = parseInput(enqueueSchema, input, 'job');
  const { project, swarm, provider, mode } = await prepare(deps, data);
  const id = newId(ID_PREFIX.job);
  const links = await enqueueIssueLinks(deps, input, data, { actor, project });
  const managed = ['review-autopilot', 'review-triage'].includes(actor.by);
  const refused = managed ? input[reviewRefusalTargets] : undefined;
  const origin = { managed, rerunId: input[rerunSource], by: actor.by };
  await deps.tx.run(async () => {
    const linked = await linkWork(deps, project.id, data, origin);
    await keepLineage(deps, data);
    const target = await jobTarget(deps, data, actor, {
      project,
      provider,
      mode,
      id: linked.loopRoot ?? id,
      independent: input[independentReview] === true,
      refusalRetry: Boolean(refused),
    });
    const now = deps.clock.now();
    const rank = await endRank(deps, data.priority);
    await deps.store.run(INSERT_JOB, [
      id,
      project.id,
      data.title,
      data.prompt,
      data.kind,
      data.parentId ?? null,
      target.provider,
      target.model,
      target.effort,
      target.targets,
      data.accountId ?? null,
      mode,
      data.baseRef ?? project.defaultBranch,
      project.defaultBranch ?? '',
      data.branch ?? null,
      toJson(data.labels),
      data.nodeAffinity ?? null,
      data.priority,
      rank,
      data.maxAttempts ?? swarm.maxAttempts,
      actor.by,
      now,
      now,
      jobMetadata(data, linked.kept, refused),
      actor.personId ?? null,
      linked.reviewSeries,
      links,
      Number(target.automatic),
    ]);
    await lineage(deps, data, { id, project, actor, managed }, linked.sources);
    await queuedEvent(deps, data, { id, project, actor });
  });

  return reload(deps, id);
};

/** Record the enqueue event in the same transaction as the job.
 * @param {QueueDeps} deps - Transaction
 * @param {z.output<typeof enqueueSchema>} data - Job
 * @param {{id:string,project:Project,actor:Actor}} created - Job identity and creator
 */
async function queuedEvent(deps, data, { id, project, actor }) {
  await deps.tx.append('job.queued', jobSubject({ id }), {
    jobId: id,
    projectId: project.id,
    title: data.title,
    priority: data.priority,
    by: actor.by,
  });
}

/**
 * Remember the chat request an issue-driven job came from.
 * @param {QueueDeps} deps - Queue services
 * @param {string} id - The queued job
 * @param {Actor} actor - Who queued it
 */
const recordIssueRequest = async (deps, id, actor) => {
  if (actor.issueRequestId) {
    await setValue(deps, {
      namespace: ISSUE_REQUESTS_NAMESPACE,
      key: id,
      value: actor.issueRequestId,
    });
  }
};

/**
 * Revalidate rerun associations and resolve explicit links before saving a job.
 * @param {QueueDeps} deps - Queue services
 * @param {EnqueueInput} input - Original job input
 * @param {z.output<typeof enqueueSchema>} data - Validated job
 * @param {{actor:Actor,project:Project}} context - Link authority and default project
 * @returns {Promise<string | null>} The links as JSON, or null when there are
 * none.
 */
const enqueueIssueLinks = async (deps, input, data, { actor, project }) => {
  const saved = input[rerunLinks];
  const scope = await linkScope(
    deps,
    actor,
    saved?.issues.length ?? data.links?.issues.length ?? 0
  );
  if (!saved) {
    if (!data.links) {
      return null;
    }
    const resolved = await deps.issues.resolve(data.links, project, {
      scope,
      authorized: actor.authorizeIssueDelivery !== false,
    });
    return toJson(resolved);
  }
  const allowed = saved.issues.filter(item =>
    seesProject(scope, item.projectId)
  );
  const visible = await deps.issues.visibleLinks(
    { ...saved, issues: allowed },
    scope
  );
  const issues = (visible?.issues ?? []).map(item => ({
    ...item,
    title: '',
    state: null,
    authorized:
      item.authorized === true && actor.authorizeIssueDelivery !== false,
  }));
  const omitted = allowed.length - issues.length;
  if (omitted) {
    data.metadata.rerunIssuesOmitted = omitted;
  }
  return toJson({ ...saved, issues });
};

/**
 * Restrict cross-project links to the sender's readable projects.
 * @param {QueueDeps} deps - Queue services
 * @param {Actor} actor - Queue principal
 * @param {number} count - Requested associations
 * @returns {Promise<readonly string[] | null>} Project ids the links may point
 * to, or null without a limit.
 */
const linkScope = async (deps, actor, count) => {
  if (actor.referenceScope === undefined && actor.personId && count) {
    const person = await deps.people.get(actor.personId);
    return readableProjects(deps.projects, person);
  }
  return actor.referenceScope ?? null;
};

/**
 * @param {QueueDeps} deps - Services
 * @param {z.output<typeof enqueueSchema>} data - Validated input
 * @returns {Promise<{ project: Project, swarm: Settings['swarm'], provider:
 * string, mode: 'ro' | 'rw'
 * }>} The project and the effective routing of the job.
 */
async function prepare(deps, data) {
  await pinReview(deps.store, data);
  const project = await deps.projects.get(data.project);
  await checkRequestedBranch(project, data.branch, deps.settings);
  const swarm = await deps.settings.get('swarm');
  const { provider, accountId, accountFailover } = accountTarget(swarm, data);
  data.accountId = accountId;
  data.accountFailover = accountFailover;

  data.labels = jobLabels(data, project.labels);
  data.mode ??= data.kind === 'review' ? 'ro' : swarm.defaultMode;

  return { project, swarm, provider, mode: data.mode };
}

/** @param {QueueDeps} deps - Transaction
 * @param {z.output<typeof enqueueSchema>} data - Work
 * @param {{id:string,project:Project,actor:Actor,managed:boolean}} created - Job
 * @param {Set<unknown>} sources - Personal context sources */
async function lineage(deps, data, { id, project, actor, managed }, sources) {
  await recordIssueRequest(deps, id, actor);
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

/** Rounds, reruns and reviews of a queue fix remain part of it.
 * @param {QueueDeps} deps - Transaction
 * @param {z.output<typeof enqueueSchema>} data - Linked job */
async function keepLineage({ store }, data) {
  const { rerunOf, fixOf } = data.metadata;
  for (const id of [data.parentId, rerunOf, fixOf]) {
    if (typeof id !== 'string') {
      continue;
    }
    const row = await store.get(
      "SELECT metadata ->> 'mergeFix' AS fix FROM jobs WHERE id=?",
      [id]
    );
    if (row?.fix) {
      data.metadata.mergeFix = String(row.fix);
      return;
    }
  }
}

/** @param {z.output<typeof enqueueSchema>} data - Validated input
 * @param {boolean} kept - Temporarily pinned for the source commit
 * @param {EnqueueInput[typeof reviewRefusalTargets]} refused - Internal review exclusions
 * @returns {string} Stored job metadata
 */
function jobMetadata(data, kept, refused) {
  return toJson({
    ...initialMetadata(data.metadata),
    ...(refused && { refusalTargets: refused }),
    ...(kept && { keptForCommit: true }),
    ...(data.accountId && data.accountFailover && { accountFailover: true }),
  });
}
