import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { digest } from '#git/queue-policy.mjs';

import { toJob } from '../job-model.mjs';
import { lockJob } from '../queue/rows.mjs';
import { forUpdate, fromJson, sqlList } from '../utils.mjs';
import { childRoot } from './children.mjs';
import { attachReview, dismiss } from './completion.mjs';
import { decide, resolveOwner, verifyFix } from './decision.mjs';
import { latestPinnedReview, review } from './dispatch.mjs';
import { policyFor } from './policy.mjs';
import {
  activeSeries,
  save,
  transition,
  waiting,
  withdrawOwnerRequest,
  freshAfterLoop,
} from './state.mjs';
import { sha } from './verdict.mjs';

/** @import {ServiceDeps,AccountsService,QueueService,ApprovalsService,ProjectsService,SettingsService,Job,Project} from '../types.d.ts' */
/** @import {Round,Policy} from './prompts.mjs' */
/** @typedef {ServiceDeps & {accounts:AccountsService,queue:QueueService,approvals:ApprovalsService,projects:ProjectsService,settings:SettingsService}} Deps */
/** @typedef {{workId:string,history:Round[],reviewId?:string,approvalId?:string,automatic?:boolean,extensions?:{round:number,limit:number,reason:string,reviewId?:string,workId:string}[],roundLimit?:number,approvedSha?:string,ownerDecision?:string,followUps?:string[],reason?:string,failures?:number,pausedFrom?:string,limit?:number,round?:number}} Series */
/** @typedef {{deps:Deps,root:Job,work:Job,project:Project,policy:Policy,data:Series}} Context */
/** @typedef {Partial<Series> & {root:string,rootTitle?:string,status:string|null,reviewCutoffAt?:number|null}} Autopilot */
const polled = [...waiting, 'review cancelled'];
/** @param {Context} ctx - Locked series */
async function advance(ctx) {
  const { deps, work, data } = ctx;
  if (['failed', 'cancelled'].includes(work.state)) {
    return save(
      ctx,
      'fix failed',
      'Fix did not complete. Retry or resume the fix to continue.'
    );
  }
  if (work.state !== 'succeeded') {
    return;
  }
  if (!work.branch || !sha.safeParse(work.metadata.commit).success) {
    return save(ctx, 'stopped', 'No branch or commit to review.');
  }
  if (data.approvalId) {
    return resolveOwner(ctx);
  }
  if (!data.reviewId) {
    return verifyFix(ctx);
  }
  const locked = await lockJob(deps, data.reviewId);
  await checkReview(ctx, toJob(locked));
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Attached review */
async function checkReview(ctx, job) {
  if (
    job.state === 'parked' &&
    ['attempts', 'target'].includes(job.metadata.parkReason)
  ) {
    await ctx.deps.queue.cancel(job.id, {
      by: 'review-autopilot',
      reason: 'Reviewer attempts exhausted',
    });
    return decide(ctx, job);
  }
  if (!['succeeded', 'failed', 'cancelled'].includes(job.state)) {
    return;
  }
  // Another review can start between completion and the next poll.
  const latest = await latestPinnedReview(ctx.deps, ctx.work);
  if (latest && latest.id !== job.id) {
    return review(ctx);
  }
  if (job.state === 'cancelled') {
    return save(
      ctx,
      'review cancelled',
      'Review cancelled. Resume it to continue.'
    );
  }
  await decide(ctx, job);
}

/** Re-read under lock so two leaders cannot advance the same series.
 * @param {Deps} deps - Services
 * @param {string} id - Root work id */
async function step(deps, id) {
  const row = await lockJob(deps, id);
  if (!polled.includes(row.review_status)) {
    return;
  }
  const root = toJob(row);
  const project = await deps.projects.get(root.projectId, { idOnly: true });
  const policy = await policyFor(deps.settings, project);
  if (!policy.enabled || policy.paused) {
    return;
  }
  /** @type {Series} */
  const data = fromJson(row.review_data, { workId: id, history: [] });
  let source = row;
  if (data.workId !== id) {
    source = await lockJob(deps, data.workId);
  }
  const work = toJob(source);
  const ctx = { deps, root, project, work, policy, data };
  if (
    root.metadata.mergeSource &&
    root.metadata.mergeSource !== digest(project.source)
  ) {
    return save(ctx, 'stopped', 'The project source changed during review.');
  }
  if (work.state === 'succeeded' && (data.reviewId || data.approvalId)) {
    const latest = await latestPinnedReview(deps, work);
    if (latest && latest.id !== data.reviewId) {
      await attachReview(deps, row, work, latest.id);
      return;
    }
  }
  if (row.review_status !== 'review cancelled') {
    await advance(ctx);
  }
}

/** @param {Deps} deps - Services */
async function tick(deps) {
  const rows = await deps.store.all(
    `SELECT id,review_status,review_data FROM jobs WHERE review_status IN ${sqlList(polled)} ORDER BY id`,
    polled
  );
  for (const row of rows) {
    try {
      await deps.tx.run(() => step(deps, row.id));
    } catch (err) {
      if (
        err instanceof z.ZodError ||
        (isVespiaryError(err) &&
          ['E_INVALID', 'E_NOT_FOUND', 'E_FORBIDDEN'].includes(err.code))
      ) {
        // The failed transaction rolled back. Another leader may have advanced
        // or stopped this series in the meantime.
        await deps.tx.run(async () => {
          const current = await deps.store.get(
            `SELECT * FROM jobs WHERE id=?${forUpdate(deps.store)}`,
            [row.id]
          );
          if (
            current &&
            current.review_status === row.review_status &&
            current.review_data === row.review_data
          ) {
            const data = fromJson(current.review_data, {});
            await withdrawOwnerRequest(deps, data);
            await transition(deps, toJob(current), 'stopped', {
              data,
              message: `Review autopilot stopped. ${err instanceof z.ZodError ? 'Invalid project settings.' : err.message}`,
            });
          }
        });
      } else {
        deps.log.warn({ err, jobId: row.id }, 'Review autopilot will retry');
      }
    }
  }
}

/** @param {Deps} deps - Services
 * @param {string} id - A job in the series */
async function lockControlRoot(deps, id) {
  const member = await deps.store.get('SELECT * FROM jobs WHERE id=?', [id]);
  const root = await childRoot(deps, member);
  return lockJob(deps, root?.id ?? id);
}

/** @param {Deps} deps - Services
 * @param {string} id - Any member of the series
 * @param {string} action - Requested operation */
async function control(deps, id, action) {
  return deps.tx.run(async () => {
    const row = await lockControlRoot(deps, id);
    if (
      !activeSeries.includes(row.review_status) &&
      !(
        row.kind === 'agent' &&
        row.mode === 'rw' &&
        ['queued', 'leased', 'running', 'parked'].includes(row.state)
      )
    ) {
      throw conflict('No active review autopilot');
    }
    const data = fromJson(row.review_data, { workId: row.id, history: [] });
    const status =
      { pause: 'paused', resume: data.pausedFrom }[action] ?? 'stopped';
    if (
      (action === 'pause' &&
        (!row.review_status || row.review_status === 'paused')) ||
      (action === 'resume' && row.review_status !== 'paused')
    ) {
      throw conflict('Review loop state changed');
    }
    if (action === 'pause') {
      data.pausedFrom = row.review_status;
    } else {
      delete data.pausedFrom;
    }
    if (action === 'cancel') {
      await cancelChild(deps, row.id, data);
    }
    if (status === 'stopped') {
      await withdrawOwnerRequest(deps, data);
    }
    await transition(deps, toJob(row), status, { data });
    return { id: row.id, status };
  });
}

/** @param {Deps} deps - Services
 * @param {string} root - Series id
 * @param {Series} data - Locked series */
async function cancelChild(deps, root, data) {
  const work = await lockJob(deps, data.workId);
  const manual = await latestPinnedReview(deps, toJob(work));
  for (const id of new Set([data.workId, data.reviewId, manual?.id])) {
    if (!id || id === root) {
      continue;
    }
    const child = await deps.store.get(
      `SELECT * FROM jobs WHERE id=?${forUpdate(deps.store)}`,
      [id]
    );
    if (
      child &&
      (child.review_root === root || id === manual?.id) &&
      ['queued', 'leased', 'running', 'parked'].includes(child.state)
    ) {
      await deps.queue.cancel(id, { by: 'review-autopilot' });
    }
  }
}

/** @param {Deps} deps - Shared daemon services */
export const createReviewService = deps => ({
  /** Resume any outstanding rounds. */
  tick: () => tick(deps),
  /** @param {Job} root - Series
   * @param {Job} work - Current work
   * @param {Job} candidate - Candidate review */
  freshAfterLoop: (root, work, candidate) =>
    freshAfterLoop(deps, root, work, candidate),
  /** @param {string} project - Project id
   * @param {string} branch - Observed ref
   * @param {string|null} head - Current head */
  observe: (project, branch, head) =>
    deps.tx.run(() => dismiss(deps, project, branch, head)),
  /** @param {string} id - Series member */
  stop: id => control(deps, id, 'stop'),
  /** @param {string} id - Series member
   * @param {'pause'|'resume'|'cancel'} action - Operation */
  control: (id, action) => control(deps, id, action),
});
