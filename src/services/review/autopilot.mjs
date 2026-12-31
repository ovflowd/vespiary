import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { reviewGrants } from '../decisions.mjs';
import { toJob } from '../job-model.mjs';
import { lockJob } from '../queue/rows.mjs';
import { childRoot } from './children.mjs';
import { dismiss } from './completion.mjs';
import { decide, verifyFix } from './decision.mjs';
import { dismissWaiting } from './dismissal.mjs';
import { latestPinnedReview, queueReview, reattach } from './dispatch.mjs';
import { endFinishedLoops } from './loop-upkeep.mjs';
import { reviewMetrics, waitingCount } from './metrics.mjs';
import { resolveOwner } from './owner.mjs';
import { policyFor } from './policy.mjs';
import {
  expireLocalContinuation,
  expireLocalFix,
  needsPublication,
  recoverPushes,
  waitForPublication,
} from './publication.mjs';
import { recoverReview } from './retry.mjs';
import {
  activeSeries,
  endedByOwner,
  manualCutoff,
  retireParked,
  save,
  transition,
  waiting,
  withdrawOwnerRequest,
  freshAfterLoop,
  finishEnrollment,
} from './state.mjs';
import { probeConflict, recheckConflict } from './target-conflicts.mjs';
import { finishTriage } from './triage.mjs';
import { sha } from './verdict.mjs';

/** @import { Enrollment } from '#git/queue/types.d.ts' */
/** @import { TargetDeps } from '#git/review-target.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Inspect } from './loop-upkeep.mjs' */
/** @import {ServiceDeps,KvService,AccountsService,QueueService,ApprovalsService,ProjectsService,SettingsService,Job,Project} from '../types.d.ts' */
/** @import {Round,Policy} from './prompts.mjs' */
/** @typedef {ServiceDeps & TargetDeps & {kv:KvService,accounts:AccountsService,queue:QueueService,approvals:ApprovalsService,projects:ProjectsService,settings:SettingsService}} Deps */
/** @typedef {{workId:string,history:Round[],manualFixes?:Record<string,string[]>,reviewId?:string,approvalId?:string,automatic?:boolean,extensions?:{round:number,limit:number,reason:string,reviewId?:string,workId:string}[],roundLimit?:number,standingLimit?:number,approvedSha?:string,pendingTargetReview?:string,ownerDecision?:string,ownerDecisionNeedsReview?:boolean,followUps?:string[],reason?:string,failures?:number,pausedFrom?:string,policy?:Policy['convergence'],strictReviewId?:string,triageId?:string,triageFailures?:number,triagedBy?:string,contractFailures?:number,retryAt?:number,dismissed?:boolean,landed?:boolean,landedHead?:string,fixFailures?:number,baseRefreshId?:string,softLimitEscalated?:boolean,publication?:{workId:string,attempts:number,next:number,waiting?:boolean,pass?:string},limit?:number,round?:number,failureAt?:number,failureVersion?:string,failureSetup?:string,recoveryTried?:boolean}} Series */
/** @typedef {{deps:Deps,root:Job,work:Job,project:Project,policy:Policy,data:Series,targetConflicted?:boolean,refused?:Job}} Context */
/** @typedef {Partial<Series> & {root:string,rootTitle?:string,status:string|null,reviewCutoffAt?:number|null,counts?:number[],trend?:string,ownerAcceptanceConfirmed?:boolean}} Autopilot */
const polled = [...waiting, 'review cancelled'];
/**
 * @param {Context} ctx - Locked series
 * @returns {Promise<void>} Settles after at most one transition.
 */
async function advance(ctx) {
  const { deps, work, data } = ctx;
  if ((data.retryAt ?? 0) > deps.clock.now()) {
    return;
  }
  if (failedFix(ctx)) {
    return recoverFix(ctx);
  }
  if (work.state !== 'succeeded') {
    return expireLocalFix(ctx);
  }
  if (!work.branch || !sha.safeParse(work.metadata.commit).success) {
    return save(ctx, 'stopped', 'No branch or commit to review.');
  }
  if (data.approvalId) {
    return resolveOwner(ctx);
  }
  if (data.triageId) {
    const triage = await lockJob(deps, data.triageId);
    const child = toJob(triage);
    const expired = await expireLocalContinuation(ctx, child, work);
    if (!expired) {
      return finishTriage(ctx, child);
    }
    return;
  }
  if (needsPublication(ctx)) {
    return waitForPublication(ctx);
  }
  if (!data.reviewId) {
    return verifyFix(ctx);
  }
  const locked = await lockJob(deps, data.reviewId);
  const child = toJob(locked);
  const expired = await expireLocalContinuation(ctx, child, work);
  if (!expired) {
    await checkReview(ctx, child);
  }
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Attached review
 * @returns {Promise<boolean | void>} Settles once the review outcome is
 * handled.
 */
async function checkReview(ctx, job) {
  if (
    job.state === 'parked' &&
    ['attempts', 'target'].includes(job.metadata.parkReason)
  ) {
    return decide(ctx, job);
  }
  if (!['succeeded', 'failed', 'cancelled'].includes(job.state)) {
    return;
  }
  // Another review can start between completion and the next poll.
  const latest = await latestPinnedReview(ctx.deps, ctx.work);
  if (latest && latest.id !== job.id) {
    return queueReview(ctx);
  }
  // Whoever cancelled it knows.
  if (job.state === 'cancelled') {
    return save(ctx, 'review cancelled');
  }
  await decide(ctx, job);
}

/** End a series the owner cancelled, withdrawing any open owner request.
 * @param {Context} ctx - Locked series
 * @returns {Promise<void>} Settles once the series is stored as stopped.
 */
async function stopSeries(ctx) {
  await withdrawOwnerRequest(ctx.deps, ctx.data);
  ctx.data.reason = endedByOwner('denied').reason;
  return save(ctx, 'stopped');
}

/** Re-read under lock so two leaders cannot advance the same series.
 * @param {Deps} deps - Services
 * @param {string} id - Root work id
 * @param {Awaited<ReturnType<typeof probeConflict>>} probe - Remote target observation
 * @param {boolean} [recovering] - A stuck loop that upkeep found still open
 * @returns {Promise<void>} Settles when the series has been advanced.
 */
async function step(deps, id, probe, recovering = false) {
  const row = await lockJob(deps, id);
  const expected = recovering ? ['stuck'] : polled;
  if (!expected.includes(row.review_status)) {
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
  policy.convergence = data.policy ?? policy.convergence;
  const source = await (data.workId === id ? row : lockJob(deps, data.workId));
  const work = toJob(source);
  const grants = await reviewGrants(deps, root.id);
  const ctx = {
    deps,
    root,
    project,
    work,
    policy: { ...policy, maxRounds: policy.maxRounds + grants.extra },
    data,
  };
  return advanceLocked(ctx, row, probe, {
    recovering,
    cancelled: grants.cancelled,
  });
}

/** @param {Context} ctx - Locked series
 * @param {Row} row - Root job
 * @param {Awaited<ReturnType<typeof probeConflict>>} probe - Remote target observation
 * @param {{recovering:boolean,cancelled:boolean}} status - Recovery and cancellation flags
 * @returns {Promise<void>} The next transition, when one is needed */
async function advanceLocked(ctx, row, probe, { recovering, cancelled }) {
  const { project, root } = ctx;
  const moved =
    root.metadata.mergeSource &&
    root.metadata.mergeSource !== digest(project.source);
  if (cancelled || moved) {
    if (recovering) {
      return;
    }
    return cancelled
      ? stopSeries(ctx)
      : save(ctx, 'stopped', 'The project source changed during review.');
  }
  const conflicted = await recheckConflict(ctx, probe);
  if (conflicted === undefined) {
    return;
  }
  ctx.targetConflicted = conflicted;
  if (recovering) {
    return recoverReview(ctx);
  }
  const attached = await reattach(ctx, row);
  if (!attached && row.review_status !== 'review cancelled') {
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
      const probe = await probeConflict(deps, row);
      await deps.tx.run(() => step(deps, row.id, probe));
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
 * @param {string} id - A job in the series
 * @returns {Promise<Row>} The locked root of the job's series.
 */
async function lockControlRoot(deps, id) {
  const member = await deps.store.get('SELECT * FROM jobs WHERE id=?', [id]);
  const root = await childRoot(deps, member);
  return lockJob(deps, root?.id ?? id);
}

/** @param {Deps} deps - Services
 * @param {string} id - Any member of the series
 * @param {string} action - Requested operation
 * @returns {Promise<{ id: any, status: any }>} The series and its new status.
 */
async function control(deps, id, action) {
  return deps.tx.run(async () => {
    const row = await lockControlRoot(deps, id);
    if (action === 'dismiss') {
      return dismissWaiting(deps, row, id);
    }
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
  for (const id of new Set([
    data.triageId,
    data.reviewId,
    data.workId,
    manual?.id,
  ])) {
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

/**
 * @param {Deps} deps - Shared daemon services
 * @returns {{ tick: () => ReturnType<typeof tick>, freshAfterLoop: (root: Job,
 * work: Job, candidate: Job) => ReturnType<typeof freshAfterLoop>, metrics:
 * (projects: readonly string[] | null) => ReturnType<typeof reviewMetrics>,
 * waitingCount: (projects: readonly string[] | null) => ReturnType<typeof
 * waitingCount>, recoverPushes: (node: string|((id:string)=>boolean), push: (id: string) =>
 * Promise<Job>) => ReturnType<typeof recoverPushes>, endFinished: (inspect:
 * Inspect) => ReturnType<typeof endFinishedLoops>, manualCutoff: (id: string)
 * => ReturnType<typeof manualCutoff>, observe: (project: string, branch:
 * string, head: string | null) => Promise<void>, stop: (id: string) =>
 * ReturnType<typeof control>, control: (id: string, action: 'pause' | 'resume'
 * | 'cancel' | 'dismiss') => ReturnType<typeof control>,
 * finishEnrollment: (request: Enrollment, reason?: string) => Promise<void> }} The review autopilot
 * operations.
 */
export const createReviewService = deps => ({
  finishEnrollment: finishEnrollment.bind(null, deps),
  /**
   * Resume any outstanding rounds.
   * @returns {ReturnType<typeof tick>} Settles when every series has been
   * visited.
   */
  tick: () => tick(deps),
  /** @param {Job} root - Series
   * @param {Job} work - Current work
   * @param {Job} candidate - Candidate review
   * @returns {ReturnType<typeof freshAfterLoop>} Whether the candidate is a new
   * review.
   */
  freshAfterLoop: (root, work, candidate) =>
    freshAfterLoop(deps, root, work, candidate),
  /**
   * @param {readonly string[]|null} projects - Visible projects
   * @returns {ReturnType<typeof reviewMetrics>} Loop statistics for the visible
   * projects.
   */
  metrics: projects => reviewMetrics(deps, projects),
  /**
   * @param {readonly string[]|null} projects - Visible projects
   * @returns {ReturnType<typeof waitingCount>} How many loops wait on someone.
   */
  waitingCount: projects => waitingCount(deps, projects),
  /** @param {string|((id:string)=>boolean)} node - Local executor or reachable clones
   * @param {(id:string)=>Promise<Job>} push - Verified daemon publication
   * @returns {ReturnType<typeof recoverPushes>} Settles once pending
   * publications were retried.
   */
  recoverPushes: (node, push) => recoverPushes(deps, node, push),
  /**
   * @param {Inspect} inspect - Reads the target branches
   * @returns {ReturnType<typeof endFinishedLoops>} Settles once landed or
   * superseded loops are closed.
   */
  endFinished: inspect =>
    endFinishedLoops(deps, inspect, async id => {
      const row = await deps.store.get(
        'SELECT id,review_data FROM jobs WHERE id=?',
        [id]
      );
      if (row) {
        const probe = await probeConflict(deps, row);
        await deps.tx.run(() => step(deps, id, probe, true));
      }
    }),
  /**
   * @param {string} id - Series root
   * @returns {ReturnType<typeof manualCutoff>} Since when manual reviews count,
   * or null.
   */
  manualCutoff: id => manualCutoff(deps, id),
  /** @param {string} project - Project id
   * @param {string} branch - Observed ref
   * @param {string|null} head - Current head
   * @returns {Promise<void>} Settles once outdated loops are dismissed.
   */
  observe: (project, branch, head) =>
    deps.tx.run(() =>
      dismiss({ ...deps, cancelJob: deps.queue.cancel }, project, branch, head)
    ),
  /**
   * @param {string} id - Series member
   * @returns {ReturnType<typeof control>} The stopped series.
   */
  stop: id => control(deps, id, 'stop'),
  /** @param {string} id - Series member
   * @param {'pause'|'resume'|'cancel'|'dismiss'} action - Operation
   * @returns {ReturnType<typeof control>} The series and its new status.
   */
  control: (id, action) => control(deps, id, action),
});

/**
 * @param {Context} ctx - Locked failed continuation
 * @returns {Promise<void>} Settles once a retry is queued or the series is
 * stuck.
 */
async function retryFix(ctx) {
  const { deps, data, work } = ctx;
  const failures = data.fixFailures ?? 0;
  if (failures >= 2 && !data.retryAt) {
    await retireParked(ctx, work);
    return save(
      ctx,
      'stuck',
      `Fix failed after two retries. ${work.error ?? work.id}`
    );
  }
  if (!data.retryAt) {
    data.fixFailures = failures + 1;
    data.retryAt = deps.clock.now() + 15000 * 2 ** failures;
    return save(
      ctx,
      'fixing',
      `Fix failed. Scheduled retry ${data.fixFailures} of 2.`
    );
  }
  delete data.retryAt;
  await deps.queue.retry(work.id, { by: 'review-autopilot' });
  await save(ctx, 'fixing');
}

/**
 * @param {Context} ctx - Current work
 * @returns {boolean} Whether the continuation ended without a result.
 */
function failedFix({ work, root }) {
  return (
    ['failed', 'cancelled'].includes(work.state) ||
    (work.id !== root.id &&
      work.state === 'parked' &&
      ['attempts', 'target'].includes(String(work.metadata.parkReason)))
  );
}

/**
 * @param {Context} ctx - Locked work
 * @returns {Promise<void>} Settles once the failure is recorded or retried.
 */
function recoverFix(ctx) {
  if (ctx.work.state === 'cancelled') {
    return save(ctx, 'review cancelled');
  }
  if (ctx.work.error?.startsWith('blocked: gate failing')) {
    return save(ctx, 'blocked', ctx.work.error);
  }
  // Another run cannot repair what stopped the commit, such as a locked key.
  const finished = ctx.work.error?.startsWith('The work is finished but');
  if (
    !finished &&
    ctx.policy.convergence === 'converge' &&
    ctx.work.id !== ctx.root.id
  ) {
    return retryFix(ctx);
  }
  return save(
    ctx,
    'fix failed',
    'Fix did not complete. Retry or resume the fix to continue.'
  );
}
