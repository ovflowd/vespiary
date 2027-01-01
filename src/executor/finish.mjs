import { createHash } from 'node:crypto';

import { isVespiaryError } from '#core/errors.mjs';
import { scrubError } from '#core/scrub.mjs';
import { CREDENTIAL_RETRY_MS } from '#git/credential-wait.mjs';
import { hunkJob } from '#git/queue/repair-policy.mjs';
import { mainModel } from '#providers/usage.mjs';
import { isStoreAway } from '#store/errors.mjs';
import { RESULT_SUMMARY_CHARS } from '#web/lib/constants.mjs';

import { returnLogin } from './account-lending.mjs';
import { cleanup, removeCredentials } from './cleanup.mjs';
import { noteGate } from './completion-gate.mjs';
import { noteRoom } from './disk-room.mjs';
import { fail, keepStopped, wasSignedOut } from './finish-failure.mjs';
import {
  generatorFailure,
  integrationBase,
  integrationResult,
} from './integration-job.mjs';
import { canFinish, endWaits, holdUnsaved } from './jail-health.mjs';
import { reportForged, beginFinishing, waitForEnd } from './job-end.mjs';
import { readStatus } from './job-files.mjs';
import { recordUsage } from './job-usage.mjs';
import { noteWrapperEnd } from './launch-breaker.mjs';
import { resumeWork } from './launch.mjs';
import { stopLeft } from './leftovers.mjs';
import { checkTarget } from './moved-target.mjs';
import { bestEffort } from './runtime.mjs';
import {
  alert,
  warnConflicts,
  deliverBranch,
  PendingPush,
  saveBranch,
} from './save-branch.mjs';
import { settle } from './settle.mjs';
import { proposeSourceWrite } from './sources.mjs';
import { saveState } from './state.mjs';

/** @import {TargetResult} from './moved-target.mjs' */
/**
 * @import {
 *   Failure,
 *   ExecutorRuntime,
 *   JobStatus,
 *   TrackedJob,
 *   Workspace,
 * } from './types.d.ts'
 */
/**
 * Records the usage windows the run reported for its account (or for the
 * provider's own login when it ran with none).
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, which carries the windows
 * @returns {Promise<void>}
 */
const recordWindows = async (runtime, item, status) => {
  const windows = status?.windows ?? [];
  if (windows.length === 0) {
    return;
  }

  await bestEffort(
    runtime,
    { what: 'record usage windows', jobId: item.id },
    () =>
      runtime.ctx.services.usageWindows.record({
        provider: item.state.job.provider,
        accountId: item.state.accountId,
        windows,
      })
  );
};

/**
 * Returns the login a job had to its account.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<void>}
 */
const loginBack = async (runtime, item, status) => {
  let signedOut = false;
  if (!succeeded(item, status)) {
    signedOut = await wasSignedOut(runtime, item, status);
  }
  await returnLogin(runtime, item, { signedOut });
};

/**
 * What happens whatever the outcome once the agent exited: its leftovers are
 * stopped, its login and usage are kept, and the shared repository is repaired.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<void>}
 */
const afterExit = async (runtime, item, status) => {
  const { workspace, guard } = item.state;
  await stopLeft(runtime, item, status);
  await bestEffort(
    runtime,
    { what: "return the job's login", jobId: item.id },
    () => loginBack(runtime, item, status)
  );
  // Only a successful turn can still need its provider home. A failed
  // usage write can leave this wrapper on disk until the next daemon start.
  let saved = false;
  try {
    await recordUsage(runtime, item, status);
    saved = true;
  } finally {
    if (!saved || !item.continuation || !succeeded(item, status)) {
      await removeCredentials(runtime, item);
    }
  }
  await recordWindows(runtime, item, status);
  const findings = await runtime.workspaces.repair({
    commonDir: workspace?.commonDir ?? null,
    snapshot: guard,
    evidenceDir: runtime.paths.job(item.id).dir,
    remote: workspace?.remote ?? false,
  });
  for (const finding of findings) {
    await alert(runtime, item.id, `Job ${item.id}: ${finding}`);
  }
};

/**
 * Revokes the git tokens minted for the job before its lease goes: a
 * satellite's call is fenced by it. They expire on their own otherwise.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
const releaseGit = async (runtime, item) => {
  await bestEffort(
    runtime,
    { what: 'revoke the git tokens minted for the job', jobId: item.id },
    () => runtime.git.release(item)
  );
};

/** @param {TrackedJob} item - Job
 * @param {JobStatus} status - Wrapper result
 * @param {Record<string,unknown>} metadata - Completion evidence */
const recordMetadata = (item, status, metadata) => {
  const reported = mainModel(
    status.usage.filter(entry => !entry.fix?.provider)
  );
  // Usage names the selected model when the agent reports none.
  metadata.reportedModel = status.reportedModel ?? undefined;
  metadata.reportedModels = status.reportedModels;
  if (hunkJob(item.state.job)) {
    metadata.repairModel = metadata.reportedModel;
  }
  item.state.model = reported ?? item.state.model;
  metadata.model = item.state.model;
  if (item.state.job.kind === 'review') {
    metadata.reviewFiles = item.state.workspace?.reviewFiles ?? null;
    metadata.reviewAccountId = item.state.accountId;
  }

  const job = item.state.job;
  const { baseCommit, checkedOutBase, branch } = item.state.workspace ?? {};
  metadata.baseCommit = integrationBase(job) || baseCommit;
  metadata.checkedOutBase = checkedOutBase;
  metadata.mergeBranch = branch;
  metadata.mergeSource = createHash('sha256')
    .update(item.state.job.project?.source ?? '')
    .digest('hex');
  metadata.checkRuns = status.checkRuns;
  metadata.testedContent = item.state.workspace?.testedContent;
  metadata.mergeReport = status.mergeReport;
  metadata.checkProblems = status.checkProblems;
  noteGate(job, status, metadata);
};

/** Preserve the highest measurement from the wrapper and the monitor.
 * @param {TrackedJob} item - Monitored job
 * @param {JobStatus} status - Successful wrapper result
 * @returns {{ peak: number; oom: boolean; }}
 * The peak for a completed run with its OOM flag cleared.
 */
const completedMemory = (item, status) => ({
  peak: Math.max(status.memoryPeak ?? 0, item.memoryPeak ?? 0),
  oom: false,
});

/** @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Finished job
 * @param {JobStatus} status - Provider result
 * @returns {Promise<TargetResult | 'resumed' | false>} Publication decision
 */
const refresh = async (runtime, item, status) => {
  // A recheck that passed had no agent turn, so it wrote no report of its own.
  if (status.rechecked && item.state.previousReport !== undefined) {
    status.resultText = item.state.previousReport;
  }
  const target = await checkTarget(runtime, item, status.sessionId);
  if (target.resume) {
    const firstFix = item.continuation?.spec.gate?.firstFix;
    if (firstFix && status.usage.some(entry => entry.fix)) {
      firstFix.spent = true;
    }
    try {
      await resumeWork(
        runtime,
        item,
        target.resume,
        target.checksFirst ? status : undefined
      );
      return 'resumed';
    } catch (error) {
      const ended = await waitForEnd(runtime, item);
      if (!ended) {
        return false;
      }
      target.failure = {
        baseMoved: true,
        retryable: true,
        error: scrubError(error),
      };
    }
  }
  return target;
};

/**
 * Saves the branch and completes the job.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ status: JobStatus, metadata: Record<string, unknown> }} outcome
 * - Its status and result metadata
 * @returns {Promise<boolean | 'resumed'>} Whether the result was recorded (false: the next
 * start does it)
 */
const succeed = async (runtime, item, { status, metadata }) => {
  const target = await refresh(runtime, item, status);
  if (!target || target === 'resumed') {
    return target;
  }
  if (item.continuation) {
    await removeCredentials(runtime, item);
  }
  recordMetadata(item, status, metadata);
  Object.assign(metadata, target.moved);
  let failure = target.failure ?? generatorFailure(item, status);
  if (!failure) {
    failure = await saveBranch(runtime, item, metadata, target.unasked);
  }
  if (failure) {
    await holdUnsaved(runtime, item, failure);
    await releaseGit(runtime, item);
    return settle(runtime, item, usage =>
      runtime.queue.fail(item.id, item.token, {
        ...usage,
        retryable: false,
        ...failure,
        checkRuns: status.checkRuns,
        exitCode: 0,
        memory: completedMemory(item, status),
      })
    );
  }
  await warnConflicts(runtime, item, target.moved?.targetConflicts);
  metadata.gateCommit =
    metadata.gatePassed === true ? metadata.commit : undefined;
  await deliverBranch(runtime, item, metadata);
  await proposeSourceWrite(runtime, item, metadata);
  await releaseGit(runtime, item);
  const result = integrationResult(item, metadata) ?? status.resultText;
  const done = await settle(runtime, item, usage =>
    runtime.queue.complete(item.id, item.token, {
      ...usage,
      exitCode: 0,
      resultSummary: result.trim().slice(0, RESULT_SUMMARY_CHARS) || null,
      resultText: result,
      metadata,
      memory: completedMemory(item, status),
    })
  );
  runtime.log.info(
    { jobId: item.id },
    done
      ? 'job succeeded'
      : 'job succeeded; recording it is left to the next start'
  );

  return done;
};

/**
 * Handles finishing that failed. A lost lease leaves the job to its new holder,
 * with an alert when its work was already committed or pushed.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ error: unknown, metadata: Record<string, unknown> }} failed - The
 * error and what was saved of the branch
 * @returns {Promise<void>}
 */
const finishFailed = async (runtime, item, { error, metadata }) => {
  if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
    const err = scrubError(error);
    runtime.log.error({ jobId: item.id, err }, 'finishing a job failed');

    return;
  }

  // An earlier try can have recorded the result, and the network lost the
  // answer. A satellite cannot tell.
  const { jobs } = runtime.ctx.services;
  const job = await jobs.get(item.id).catch(() => null);
  if (job?.state === 'succeeded') {
    runtime.log.info({ jobId: item.id }, 'the result was recorded before');

    return;
  }

  runtime.log.warn(
    { jobId: item.id },
    'lease lost while finishing; leaving the job to its new holder'
  );

  if (metadata.committed || metadata.pushed) {
    await alert(
      runtime,
      item.id,
      `Job ${item.id} lost its lease while finishing, after its work was ${metadata.pushed ? 'pushed' : 'committed'}: ` +
        'its new holder may run it again on the same branch'
    );
  }
};

/**
 * Whether the agent succeeded: a clean exit, no reported error, nothing stopped
 * it.
 *
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status
 * @returns {status is JobStatus} True on success
 */
const succeeded = (item, status) =>
  status !== null &&
  status.exitCode === 0 &&
  !status.isError &&
  item.stopping === null;

/**
 * Records how a job ended that nobody stopped.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ status: JobStatus | null, metadata: Record<string, unknown> }} outcome
 * - Its status and result metadata
 * @returns {Promise<boolean | 'resumed'>} Whether the result was recorded
 */
const conclude = async (runtime, item, { status, metadata }) => {
  const { state } = item;
  Object.assign(metadata, {
    accountId: state.accountId,
    model: state.model,
    sessionId: status?.sessionId ?? null,
    launcher: state.launcher,
    worktree: state.workspace?.cwd ?? null,
  });

  if (succeeded(item, status)) {
    return succeed(runtime, item, { status, metadata });
  }
  await releaseGit(runtime, item);
  return fail(runtime, item, status);
};

/**
 * Leaves a job that ended as it is, with its lease, until Git runs in its
 * sandbox or the database answers again. The monitor asks again, and takes it
 * for no job that hangs.
 * That can take long and nothing of the job runs any more, so its token and its
 * copy of a login end here. A login that cannot be returned now, as on a full
 * disk, stays until the job is finished.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
const putOff = async (runtime, item) => {
  if (!item.waitsForGit) {
    await bestEffort(
      runtime,
      { what: 'end the access of a job that waits', jobId: item.id },
      async () => {
        const { tokenId } = item.state;
        if (tokenId) {
          await runtime.ctx.services.tokens.revoke(tokenId);
          item.state.tokenId = null;
        }
        const status = await readStatus(runtime.paths, item);
        await loginBack(runtime, item, status);
        await removeCredentials(runtime, item);
      }
    );
  }
  if (item.state.pendingPush) {
    await bestEffort(
      runtime,
      { what: 'save pending push', jobId: item.id },
      () => saveState(runtime.paths, item)
    );
  }
  item.continuation = undefined;
  item.waitsForGit = true;
  item.finishing = false;
};

/**
 * A push that waits is tried again later, and so is all that the database was
 * away for. Anything else waits only while the sandbox cannot take it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ error: unknown, started: number }} failed - The error, and when
 * this attempt began
 * @returns {Promise<boolean>} Whether finishing is put off
 */
const waitsAfter = async (runtime, item, { error, started }) => {
  if (error instanceof PendingPush || isStoreAway(error)) {
    item.nextEndAt = started + CREDENTIAL_RETRY_MS;

    return true;
  }
  const waits = await endWaits(runtime, item, error);

  return waits;
};

/**
 * The agent has exited (status.json written, or the process is gone), or an
 * isolated job was stopped: once nothing of it runs any more, record, repair,
 * commit, push, settle. A job whose result could not be recorded before the
 * daemon stopped stays on disk for the next start, and one that ended while Git
 * cannot run in its sandbox, as on a full disk, or while the database is away
 * waits until it can be finished.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
export const finish = async (runtime, item) => {
  const ending = beginFinishing(runtime, item);
  if (!ending) {
    return;
  }

  const ended = await ending;
  if (!ended) {
    runtime.release(item);

    return;
  }

  // Asked when it ended: room can free up while it waits to be finished.
  await noteRoom(runtime, item);
  const started = runtime.ctx.clock.now();
  if (started < (item.nextEndAt ?? 0)) {
    item.finishing = false;

    return;
  }
  const ready = await canFinish(runtime);
  if (!ready) {
    await putOff(runtime, item);

    return;
  }

  /** @type {Record<string, unknown>} */
  const metadata = {};
  /** @type {boolean | 'resumed'} */
  let recorded = true;
  let waits = false;
  try {
    const status = await readStatus(runtime.paths, item);
    await reportForged(runtime, item);
    await noteWrapperEnd(runtime, item, status);
    // Keep the wrapper status and lease if even the retry store fails.
    recorded = !status?.usage.length || item.state.usageRecorded;
    await afterExit(runtime, item, status);
    await keepStopped(runtime, item, status);
    recorded = true;

    if (item.stopping === 'cancelled' || item.stopping === 'lost') {
      await releaseGit(runtime, item);
      runtime.log.info(
        { jobId: item.id, reason: item.stopping },
        'job stopped'
      );

      return;
    }

    recorded = await conclude(runtime, item, { status, metadata });
  } catch (error) {
    waits = await waitsAfter(runtime, item, { error, started });
    if (!waits) {
      await finishFailed(runtime, item, { error, metadata });
    }
  } finally {
    if (waits) {
      await putOff(runtime, item);
    } else if (recorded === true) {
      await cleanup(runtime, item);
    } else if (!recorded) {
      runtime.release(item);
    }
  }
};
