import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import { reviewGrants } from '../decisions.mjs';
import { toJob } from '../job-model.mjs';
import { lockJob } from '../queue/rows.mjs';
import { childRoot } from './children.mjs';
import { attachReview, dismiss } from './completion.mjs';
import { decide, verifyFix } from './decision.mjs';
import { dismissWaiting } from './dismissal.mjs';
import { latestPinnedReview, queueReview } from './dispatch.mjs';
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
import { lockRepairFailed, recoverReview } from './retry.mjs';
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
} from './state.mjs';
import { finishTriage } from './triage.mjs';
import { sha } from './verdict.mjs';

/** @import { TargetDeps } from '#git/review-target.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Inspect } from './loop-upkeep.mjs' */
/** @import {ServiceDeps,AccountsService,QueueService,ApprovalsService,ProjectsService,SettingsService,Job,Project} from '../types.d.ts' */
/** @import {Round,Policy} from './prompts.mjs' */
/** @typedef {ServiceDeps & TargetDeps & {accounts:AccountsService,queue:QueueService,approvals:ApprovalsService,projects:ProjectsService,settings:SettingsService}} Deps */
/** @typedef {{workId:string,history:Round[],reviewId?:string,approvalId?:string,automatic?:boolean,extensions?:{round:number,limit:number,reason:string,reviewId?:string,workId:string}[],roundLimit?:number,standingLimit?:number,approvedSha?:string,ownerDecision?:string,followUps?:string[],reason?:string,failureAt?:number,failureVersion?:string,failureSetup?:string,recoveryTried?:boolean,lockfileFix?:string,failures?:number,pausedFrom?:string,policy?:Policy['convergence'],strictReviewId?:string,triageId?:string,triageFailures?:number,triagedBy?:string,contractFailures?:number,retryAt?:number,dismissed?:boolean,landed?:boolean,fixFailures?:number,baseRefreshId?:string,softLimitEscalated?:boolean,publication?:{workId:string,attempts:number,next:number,waiting?:boolean,pass?:string},limit?:number,round?:number}} Series */
/** @typedef {{deps:Deps,root:Job,work:Job,project:Project,policy:Policy,data:Series}} Context */
/** @typedef {Partial<Series> & {root:string,rootTitle?:string,status:string|null,reviewCutoffAt?:number|null,counts?:number[],trend?:string}} Autopilot */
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

/** Attach a newer pinned review that finished while the series was waiting.
 * @param {Deps} deps - Services
 * @param {Row} row - Locked root
 * @param {Job} work - Current work
 * @param {Series} data - Locked series
 * @returns {Promise<boolean>} Whether a review was attached */
async function reattach(deps, row, work, data) {
  if (work.state !== 'succeeded' || !(data.reviewId || data.approvalId)) {
    return false;
  }
  const latest = await latestPinnedReview(deps, work);
  if (!latest || latest.id === data.reviewId || data.triageId) {
    return false;
  }
  await attachReview(deps, row, work, latest.id);
  return true;
}

/** Lock the work a series currently follows.
 * @param {Deps} deps - Services
 * @param {Row} row - Locked root
 * @param {Series} data - Series state
 * @returns {Row | Promise<Row>} The root row itself, or the locked follow-up
 * job.
 */
const lockWork = (deps, row, data) =>
  data.workId === row.id ? row : lockJob(deps, data.workId);

/** Re-read under lock so two leaders cannot advance the same series.
 * @param {Deps} deps - Services
 * @param {string} id - Root work id
 * @param {{row:Row,stale:boolean}} [stuck] - Snapshot already checked for landing and replacement
 * @returns {Promise<void>} Settles when the series has been advanced.
 */
async function step(deps, id, stuck) {
  const row = await lockJob(deps, id);
  if (
    stuck
      ? row.review_status !== 'stuck' ||
        row.review_data !== stuck.row.review_data
      : !polled.includes(row.review_status)
  ) {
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
  const source = await lockWork(deps, row, data);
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
  if (grants.cancelled) {
    return stopSeries(ctx);
  }
  if (
    root.metadata.mergeSource &&
    root.metadata.mergeSource !== digest(project.source)
  ) {
    return save(ctx, 'stopped', 'The project source changed during review.');
  }
  if (stuck) {
    return recoverReview(ctx, stuck.stale);
  }
  const attached = await reattach(deps, row, work, data);
  if (attached) {
    return;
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
 * | 'cancel' | 'dismiss') => ReturnType<typeof control> }} The review autopilot
 * operations.
 */
export const createReviewService = deps => ({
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
    endFinishedLoops(deps, inspect, (row, stale) =>
      step(deps, row.id, { row, stale })
    ),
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
  if (ctx.work.metadata.repairLockfile && ctx.data.lockfileFix) {
    return lockRepairFailed(ctx);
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
