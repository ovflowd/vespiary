import { z } from 'zod';

import { MAX_JOB_ATTEMPTS, PROVIDER_IDS } from '#config/constants.mjs';
import { effort } from '#config/effort.mjs';
import { modelId } from '#config/fields.mjs';
import { jobCpuSchema, projectCpuSchema } from '#config/sections/capacity.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { isCheckRun } from '#executor/integration-job.mjs';
import { orchestratorOfScope } from '#orchestrator/instances.mjs';
import { toJson } from '#store/columns.mjs';

import { joinRepair } from '../ci-repair-limits.mjs';
import { ISSUE_REQUESTS_NAMESPACE, JOB_PROMPT_MAX } from '../constants.mjs';
import { prioritySchema } from '../input-schemas.mjs';
import { linkInput } from '../issues/references.mjs';
import {
  allowsJobBranch,
  checkRequestedBranch,
  inSeries,
  isRoundBranch,
  publicationLineage,
  projectJobBranches,
  publishableBranch,
} from '../job-branch.mjs';
import { setValue } from '../kv.mjs';
import { pinReview } from '../merge-policy.mjs';
import { pushesBranches } from '../project-model.mjs';
import { readableProjects, seesProject } from '../read-scope.mjs';
import { startReview } from '../review/completion.mjs';
import { keepTask } from '../tasks/lineage.mjs';
import { keepIssueWork, withIssueWriters } from '../tasks/words.mjs';
import { keepSourceBases } from '../work-base.mjs';
import { accountTarget } from './account.mjs';
import { linkWork, inheritContext, rerunSource } from './continuation.mjs';
import { holdForLanding, keepLandingBase } from './landing-wait.mjs';
import { byPerson, initialMetadata, jobLabels } from './metadata.mjs';
import { resolveTarget } from './model.mjs';
import { reviewRefusalTargets } from './refusal-targets.mjs';
import { keepTarget, prepareSpawn, recordRelations } from './relations.mjs';
import { endRank, jobSubject, lockJob, lockProject, reload } from './rows.mjs';
import { keepSelfStarted } from './self-started.mjs';

/** @import { refusedTargets } from './refusal-targets.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import {JobLinks} from '../issues/types.d.ts' */
/** @import { Actor, Job, JobState, Project, QueueDeps } from '../types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */

export const retryWork = Symbol('retryWork');
export const rerunLinks = Symbol('rerunLinks');

/** @typedef {z.input<typeof enqueueSchema> & {[retryWork]?: Record<string,unknown>, [rerunSource]?: string, [rerunLinks]?: JobLinks, [reviewRefusalTargets]?: ReturnType<typeof refusedTargets>}} EnqueueInput */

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
  startAfter: z.literal('landed').optional(),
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
  cpu: jobCpuSchema.optional(),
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
         updated_at, metadata, requester_id, review_series_id, issue_links)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Resolve the provider after the continuation has selected its node.
 * @param {QueueDeps} deps - Services
 * @param {z.output<typeof enqueueSchema>} data - Job
 * @param {Actor} actor - Creator
 * @param {{project:Project,provider:string,mode:'rw'|'ro',id:string,linked:Awaited<ReturnType<typeof linkWork>>}} options - Publication owner and routing
 * @returns {ReturnType<typeof resolveTarget>} Model choices
 */
async function jobTarget(
  deps,
  data,
  actor,
  { project, provider, mode, id, linked }
) {
  const owner = linked.loopRoot ?? id;
  if (mode === 'rw' && data.branch && isRoundBranch(data.branch)) {
    const sourceIds = await publicationLineage(
      deps,
      project.id,
      linked.publicationSources
    );
    if (!inSeries([owner, ...sourceIds], data.branch)) {
      throw invalid(
        'Cannot publish a reserved round branch outside this job’s lineage'
      );
    }
  }

  if (
    mode === 'rw' &&
    data.branch &&
    !publishableBranch(owner, data.branch, data.branch) &&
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
  return resolveTarget(deps, project.providerOverrides, provider, {
    ...data,
    job: { kind: data.kind, mode },
  });
}

/** What a job takes over from the work it belongs to.
 * @param {QueueDeps} deps - The service's dependencies
 * @param {string} project - Project id
 * @param {Parameters<typeof keepLineage>[1] & Parameters<typeof joinRepair>[2]} data - The job
 * @param {Actor} actor - Who queued it
 */
const inherit = async (deps, project, data, actor) => {
  await keepLineage(deps, data);
  await keepSelfStarted(deps, data, actor);
  await keepIssueWork(deps, data, actor);
  await joinRepair(deps, project, data, actor.by);
};

/**
 * Refuses a job for a worker that ended since its request was let in: who
 * cancelled it with its sub-jobs did not see this one. Locks the worker's row,
 * so before the project's.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {string | undefined} worker - The job whose agent asks, if one does
 * @returns {Promise<void>}
 */
const assertStillRuns = async (deps, worker) => {
  if (!worker) {
    return;
  }

  const row = await lockJob(deps, worker);

  if (row.state !== 'running') {
    throw forbidden('Only assigned running workers may spawn');
  }
};

/**
 * Queues a job at the end of its priority. Fields left out come from the
 * swarm settings and the project.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {EnqueueInput} input - The job
 * @param {Actor} actor - Who queued it
 * @param {(id: string) => Promise<void>} [within] - More to write before the
 * job can be seen. Callers that need this use it instead of a transaction of
 * their own, which would be open while the Git host is asked about links
 * @returns {Promise<Job>} The queued job
 */
export const enqueue = async (deps, input, actor, within) => {
  const { store, tx } = deps;
  const data = parseInput(enqueueSchema, input, 'job');
  const route = await prepare(deps, data);
  const { project, swarm, provider, mode } = route;
  applyCpu(data, project, actor.by, mode);
  const id = newId(ID_PREFIX.job);
  const links = await enqueueIssueLinks(deps, input, data, { actor, project });
  const writer = await withIssueWriters(deps, actor, links, project);
  const managed = ['review-autopilot', 'review-triage'].includes(actor.by);
  const rerunId = input[rerunSource];
  const { defaultBranch } = project;
  const origin = { managed, rerunId, defaultBranch, by: actor.by };
  return tx.run(async () => {
    await assertStillRuns(deps, actor.worker);
    const linked = await linkWork(deps, project.id, data, origin);
    await inherit(deps, project.id, data, writer);
    const target = await jobTarget(deps, data, actor, { ...route, id, linked });
    await keepTarget(deps, project, data, origin);
    await keepLandingBase(deps, project, data);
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
      jobMetadata(data, writer, linked.kept, input),
      requesterOf(actor),
      linked.reviewSeries,
      links,
    ]);
    await recordIssueRequest(deps, id, actor);
    await lineage(deps, data, { id, project, actor, origin }, linked.sources);
    // Row FOR UPDATE on the project, after the job rows that a review locks in
    // `lineage`: resume and retry take them in that order too.
    await lockProject(deps, project.id);
    await announce(tx, { id, project, data, by: actor.by });
    await within?.(id);

    return reload(deps, id);
  });
};

/**
 * Records that a job was queued.
 * @param {QueueDeps['tx']} tx - The open transaction
 * @param {{id:string,project:Project,data:z.output<typeof enqueueSchema>,by:string}} job - What was queued, and by whom
 */
const announce = async (tx, { id, project, data, by }) => {
  await tx.append('job.queued', jobSubject({ id }), {
    jobId: id,
    projectId: project.id,
    title: data.title,
    priority: data.priority,
    by,
  });
};

/**
 * Whose private notes a job gets. Nobody's when a token queued it: the token
 * could read them in the result.
 * @param {Actor} actor - Who queued it
 * @returns {string | null} The person's id
 */
const requesterOf = ({ personId, tokenId }) => (!tokenId && personId) || null;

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
  const discovered = new Set(
    allowed.filter(item => item.discovered).map(item => item.url)
  );
  const issues = (visible?.issues ?? []).map(item => ({
    ...item,
    ...(discovered.has(item.url) && { discovered: true }),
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

/** @param {z.output<typeof enqueueSchema>} data - Linked job
 * @param {string|undefined} rerunId - Verified source of a copy
 * @returns {(string|null|undefined)[]} The sub-job or copy source. Fixes and
 * reviews take their target from the job they continue. */
const madeFrom = (data, rerunId) => {
  const child = data.kind === 'agent' && !data.metadata.fixOf;
  return [data.parent, rerunId, child ? data.parentId : undefined];
};

/** @param {QueueDeps} deps - Transaction
 * @param {z.output<typeof enqueueSchema>} data - Work
 * @param {{id:string,project:Project,actor:Actor,origin:{managed:boolean,rerunId?:string}}} created - Job
 * @param {Set<unknown>} sources - Personal context sources */
async function lineage(deps, data, created, sources) {
  const { id, project, actor, origin } = created;
  await keepSourceBases(deps, project, id, madeFrom(data, origin.rerunId));
  await keepTask(deps, { id, project: project.id }, data);
  await recordRelations(deps, data, id, {
    project: project.id,
    actor: actor.by,
  });
  await holdForLanding(deps, id, data);
  if (data.parent || data.followUpOf) {
    sources.add(data.parent ?? data.followUpOf);
  }
  await startReview(deps, id, data, origin.managed);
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
 * @param {Actor} actor - Creator
 * @param {boolean} kept - Temporarily pinned for the source commit
 * @param {EnqueueInput} internal - The job as asked for, with queue-owned recovery details and review exclusions
 * @returns {string} Stored job metadata
 */
function jobMetadata(data, actor, kept, internal) {
  const refused = internal[reviewRefusalTargets];
  // What a person writes to their reviewer decides the verdict, so only the
  // daemon's reviews stand on their own. A copy takes the mark of its source.
  const byHand =
    data.kind === 'review' &&
    actor.by.startsWith('person:') &&
    !internal[rerunSource];

  return toJson({
    ...initialMetadata(data.metadata),
    ...(data.startAfter && { startAfter: data.startAfter }),
    ...internal[retryWork],
    ...(refused && { refusalTargets: refused }),
    ...(byHand && { byHand: true }),
    // Failover leaves a provider alone that a person named.
    ...(data.provider &&
      !internal[rerunSource] &&
      byPerson(actor) && { providerChosen: true }),
    cpu: data.cpu,
    ...(kept && { keptForCommit: true }),
    ...(data.accountId && data.accountFailover && { accountFailover: true }),
    // The program that asked. Its work counts as its person's own when it
    // lands (`contributors` in the merge queue).
    ...(actor.tokenId && { tokenId: actor.tokenId }),
    // Its token is revoked and pruned with every setup, and stays nobody's.
    ...(orchestratorOfScope(actor.principal) && { byOrchestrator: true }),
    ...(actor.askedFor && { askedFor: actor.askedFor }),
  });
}

/** Snapshot CPU defaults alongside the routing choices.
 * @param {z.output<typeof enqueueSchema>} data - Validated job
 * @param {Project} project - Project defaults
 * @param {string} createdBy - Queue principal
 * @param {Job['mode']} mode - Effective job mode */
function applyCpu(data, project, createdBy, mode) {
  const check = isCheckRun({ createdBy, mode, metadata: data.metadata });
  const defaultsCpu = projectCpuSchema.safeParse(
    project.providerOverrides.cpu
  ).data;
  const cores =
    data.cpu?.cores ??
    (check ? defaultsCpu?.checkCores : undefined) ??
    defaultsCpu?.cores;
  const affinity = data.cpu?.affinity ?? defaultsCpu?.affinity;
  data.cpu = cores || affinity ? { cores, affinity } : undefined;
}
