import { jobCpuSchema } from '#config/sections/capacity.mjs';
import { conflict, notFound } from '#core/errors.mjs';

import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
  HISTORY_STATES,
} from '../constants.mjs';
import { ownBranch } from '../job-branch.mjs';
import { toJob } from '../job-model.mjs';
import { manualReviewStatuses } from '../review/state.mjs';
import { assertRepeatable, rerunSource } from './continuation.mjs';
import { retryWork, rerunLinks, enqueue } from './enqueue.mjs';
import { rerunNode } from './job-node.mjs';
import { assertReleasable } from './job-waits.mjs';
import { unfinishedWork } from './metadata.mjs';
import { chosenTarget } from './node-target.mjs';
import { assertReviewActive } from './review-stop.mjs';

/** @import { z } from 'zod' */
/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Actor,
 *   Job,
 *   QueueDeps,
 *   ReleaseOptions,
 *   Services,
 * } from '../types.d.ts'
 */
/** @import { enqueueSchema } from './enqueue.mjs' */
/** @import { EnqueueInput } from './enqueue.mjs' */

/**
 * The branch a rerun asks for: the one the original asked for, and none when
 * the executor named it after the original. Reusing `vespiary/<old id>` would
 * check out the original's branch (or collide with its worktree) instead of
 * starting fresh from the base ref.
 *
 * @param {Job} job - The original job
 * @returns {string | null} The requested branch
 */
const requestedBranch = job => {
  const generated = [
    `${DEFAULT_BRANCH_PREFIX}${job.id}`,
    `${FALLBACK_BRANCH_PREFIX}${job.id}`,
    ownBranch(job.id),
  ];

  return job.branch && !generated.includes(job.branch) ? job.branch : null;
};

/**
 * Where a copy runs and with what. One that may leave the node also leaves the
 * model which that node prefers.
 *
 * @param {QueueDeps} deps - The store and settings
 * @param {Row} row - The finished job
 * @returns {Promise<Pick<EnqueueInput, 'nodeAffinity' | 'model' | 'effort'>>} The fields of the copy
 */
const copyPlace = async (deps, row) => {
  const nodeAffinity = await rerunNode(deps, row);
  const { model, effort, nodeAffinity: before } = toJob(row);
  if (nodeAffinity === before) {
    return { nodeAffinity, model, effort };
  }
  const chosen = await chosenTarget(deps, row);
  return { nodeAffinity, ...chosen };
};

/** A parent deleted from the history since would make enqueue reject the copy,
 * so it runs without one.
 *
 * @param {QueueDeps} deps - The store
 * @param {Job} job - The finished job
 * @returns {Promise<string | null>} Its parent, if that is still there */
const keptParent = async ({ store }, { parentId }) => {
  if (!parentId) {
    return null;
  }

  const found = await store.get('SELECT id FROM jobs WHERE id = ?', [parentId]);
  return found ? parentId : null;
};

/**
 * The job a rerun of a finished job queues: same project, prompt and
 * options, linked to the original by `metadata.rerunOf`. Callers queue it
 * through `enqueue`, or through `enqueueFor` when an orchestrator's job may
 * need to wait for a runner approval.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} id - The finished job
 * @param {{ keepAccount?: boolean } & ReleaseOptions} [options] - With
 * `keepAccount: false` it leaves the account pin behind, for callers that could
 * not have set one when enqueueing (the MCP surface); `release` lets the
 * caller rerun a job held for a runner approval that was never granted
 * @returns {Promise<EnqueueInput & { [rerunSource]: string }>} The new job's input
 * @throws {VespiaryError} `E_FORBIDDEN` for a job held for a runner approval
 * the caller may not release
 */
export const rerunInput = async (deps, id, options = {}) => {
  const row = await deps.store.get('SELECT * FROM jobs WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`job ${id} not found`);
  }

  const job = toJob(row);

  if (!HISTORY_STATES.includes(/** @type {any} */ (job.state))) {
    throw conflict(
      `only succeeded, failed or cancelled jobs can be rerun (job ${id} is ${job.state})`
    );
  }

  assertRepeatable(job);
  if (job.createdBy === 'review-triage') {
    throw conflict(
      `The review loop starts triage itself, so job ${id} cannot run again`
    );
  }

  // A job cancelled because its runner approval was denied or expired must
  // not come back as a copy, or a rerun would get around the human.
  await assertReleasable(deps, row, options);
  await assertReviewActive(deps, job.kind, job.id);

  const parentId = await keptParent(deps, job);
  const dependencies = await deps.store.all(
    "SELECT related_id FROM job_relations WHERE job_id=? AND relation='dependsOn'",
    [id]
  );

  const place = await copyPlace(deps, row);

  // Metadata is left behind on purpose: after a run it holds that run's
  // worktree, push, acknowledgement and runner hold, which would be wrong on
  // a new job.
  return {
    [rerunSource]: id,
    [retryWork]: unfinishedWork(row, deps.clock.now(), options.startFresh),
    project: job.projectId,
    title: job.title,
    [rerunLinks]: job.links,
    prompt: job.prompt,
    kind: job.kind,
    parentId,
    provider: /** @type {z.input<typeof enqueueSchema>['provider']} */ (
      job.provider
    ),
    ...repeatAccount(job, options),
    mode: job.mode,
    baseRef: job.baseRef,
    branch: requestedBranch(job),
    labels: job.labels,
    ...place,
    priority: job.priority,
    maxAttempts: job.maxAttempts,
    dependsOn: dependencies.map(edge => edge.related_id),
    ...(job.metadata.startAfter === 'landed' &&
      dependencies.length > 0 && { startAfter: 'landed' }),
    cpu: jobCpuSchema.safeParse(job.metadata.cpu).data,
    metadata: {
      rerunOf: id,
      ...(job.metadata.providerLocked === true && { providerLocked: true }),
      ...(job.metadata.providerChosen === true && { providerChosen: true }),
      ...(job.metadata.byHand === true && { byHand: true }),
    },
  };
};

/**
 * Queues a finished job's work again as a new job. Unlike a retry, the
 * original keeps its state, output and result.
 *
 * @param {QueueDeps} deps - The service's dependencies
 * @param {string} id - The finished job
 * @param {Actor} actor - Who reran it
 * @param {{ keepAccount?: boolean } & ReleaseOptions} [options] - As for
 * `rerunInput`
 * @returns {Promise<Job>} The new job
 */
export const rerun = async (deps, id, actor, options = {}) => {
  const input = await rerunInput(deps, id, options);

  return enqueue(deps, input, actor);
};

// An ended loop will never poll its child again. Only a new review
// created after the cutoff can supply a fresh manual verdict.
/** @param {Services} services - Jobs
 * @param {Job} source - Previous attempt
 * @returns {Promise<boolean>} Whether the review must run as a new job */
async function needsFreshReview(services, source) {
  if (
    source.kind !== 'review' ||
    !source.autopilot ||
    !['failed', 'cancelled'].includes(source.state)
  ) {
    return false;
  }
  const root = await services.jobs.get(source.autopilot.root);
  return manualReviewStatuses.includes(root.autopilot?.status ?? '');
}

const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/** A branch below finished work may be gone by now, so the queue looks up the
 * target under it. Continued work names its target, and read-only work reads
 * what it was asked to read.
 * @param {Job} source - Job to repeat
 * @returns {boolean} False also for a base pinned to a commit or tag. */
const movingBase = source =>
  source.state === 'succeeded' &&
  source.mode === 'rw' &&
  !source.parentId &&
  !revision.test(source.baseRef ?? '') &&
  !source.baseRef?.startsWith('refs/tags/');

/**
 * Choose the transition here so every caller uses the same attempt budget.
 * A cancellation clears the token but retains the node of a leased job.
 * @param {Services} services - Daemon services
 * @param {string} id - Source job
 * @param {ReleaseOptions & {actor:Actor,sameCommit?:boolean,keepAccount?:boolean}} options - Caller permissions and base choice
 * @param {(input:z.input<typeof enqueueSchema>)=>Promise<{job:Job,approvalRef:string|null}>} submit - Surface-specific approval checks
 * @returns {Promise<{ job: Job, approvalRef: string | null, mode: string }>}
 * The released or newly queued job; `mode` says which.
 */
export const runAgain = async (services, id, { actor, ...options }, submit) => {
  const source = await services.jobs.get(id);
  const { state, attempts, maxAttempts, leaseNode } = source;
  if (!['parked', 'cancelled', 'failed', 'succeeded'].includes(state)) {
    throw conflict(`job ${id} is already ${state}`);
  }
  if (options.sameCommit && state !== 'succeeded') {
    throw conflict('Only succeeded jobs can use the same commit');
  }
  const fresh = await needsFreshReview(services, source);
  if (!fresh && (state === 'parked' || (state === 'cancelled' && !leaseNode))) {
    const job = await services.queue.resume(id, actor, options);
    return { mode: 'resumed', job, approvalRef: null };
  }
  if (
    ['failed', 'cancelled'].includes(state) &&
    !fresh &&
    attempts < maxAttempts
  ) {
    const job = await services.queue.retry(id, actor, {
      ...options,
      keepAttempts: true,
    });
    return { mode: 'retried', job, approvalRef: null };
  }
  const input = await services.queue.rerunInput(id, options);
  const commit = source.metadata.baseCommit;
  if (options.sameCommit) {
    if (typeof commit !== 'string' || !revision.test(commit)) {
      throw conflict('No recorded base commit');
    }
    input.baseRef = commit;
    input.branch = null;
  } else if (movingBase(source)) {
    input.baseRef = null;
  }
  const result = await submit(input);
  return { mode: 'new', ...result };
};

/** @param {Job} job - Original job
 * @param {ReleaseOptions & {keepAccount?:boolean}} options - Override
 * @returns {{ accountId: string | null, accountFailover?: boolean }} Account
 * choice for the new job.
 */
function repeatAccount(job, options) {
  if (options.accountId !== undefined) {
    return {
      accountId: options.accountId,
      accountFailover: options.accountFailover,
    };
  }
  if (options.keepAccount === false) {
    return { accountId: null };
  }
  return {
    accountId: job.accountId,
    accountFailover:
      options.accountFailover ?? job.metadata.accountFailover === true,
  };
}
