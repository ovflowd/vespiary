import { conflict, notFound } from '#core/errors.mjs';

import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
  HISTORY_STATES,
} from '../constants.mjs';
import { toJob } from '../job-model.mjs';
import { rerunSource } from './continuation.mjs';
import { enqueue, releaseHold } from './manage.mjs';
import { assertReviewActive } from './review-stop.mjs';

/** @import { z } from 'zod' */
/** @import { Actor, Job, QueueDeps, ReleaseOptions } from '../types.d.ts' */
/** @import { enqueueSchema } from './manage.mjs' */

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
  ];

  return job.branch && !generated.includes(job.branch) ? job.branch : null;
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
 * @returns {Promise<z.input<typeof enqueueSchema> & { [rerunSource]: string }>} The new job's input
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

  // A job cancelled because its runner approval was denied or expired must
  // not come back as a copy, or a rerun would get around the human.
  releaseHold(row, options);
  await assertReviewActive(deps, job.kind, job.id);

  // A parent deleted from the history since would make enqueue reject the
  // copy, so it runs without one.
  let parent = null;

  if (job.parentId) {
    parent = await deps.store.get('SELECT id FROM jobs WHERE id = ?', [
      job.parentId,
    ]);
  }

  // Metadata is left behind on purpose: after a run it holds that run's
  // worktree, push, acknowledgement and runner hold, which would be wrong on
  // a new job.
  return {
    [rerunSource]: id,
    project: job.projectId,
    title: job.title,
    prompt: job.prompt,
    kind: job.kind,
    parentId: parent ? job.parentId : null,
    provider: /** @type {z.input<typeof enqueueSchema>['provider']} */ (
      job.provider
    ),
    model: job.model,
    effort: job.effort,
    accountId: options.keepAccount === false ? null : job.accountId,
    mode: job.mode,
    baseRef: job.baseRef,
    branch: requestedBranch(job),
    labels: job.labels,
    nodeAffinity: job.nodeAffinity,
    priority: job.priority,
    maxAttempts: job.maxAttempts,
    metadata: { rerunOf: id },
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
