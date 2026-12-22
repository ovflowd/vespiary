import { createHash } from 'node:crypto';

import { isVespiaryError } from '#core/errors.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { prepareTransport } from '#git/transport.mjs';

import { returnLogin } from './account-lending.mjs';
import { staleBase } from './base-freshness.mjs';
import { cleanup, removeCredentials } from './cleanup.mjs';
import { SUMMARY_CHARS } from './constants.mjs';
import { fail } from './finish-failure.mjs';
import { integrationBase, isIntegration } from './integration-job.mjs';
import { readStatus } from './job-files.mjs';
import { saveUsage } from './job-usage.mjs';
import { reap } from './reap.mjs';
import { bestEffort } from './runtime.mjs';
import {
  alert,
  commitAndPush,
  deliverBranch,
  reportBranchError,
} from './save-branch.mjs';
import { settle } from './settle.mjs';
import { proposeSourceWrite } from './sources.mjs';
import { saveState } from './state.mjs';

/**
 * @import {
 *   ExecutorRuntime,
 *   JobStatus,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/**
 * Records the job's usage once: a restart that finishes the job again must not
 * count it twice.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, which carries the usage
 * @returns {Promise<void>}
 */
const recordUsage = async (runtime, item, status) => {
  if (!status || item.state.usageRecorded) {
    return;
  }

  await item.usageWrite;
  item.state.usageRecorded = await saveUsage(runtime, item, status.usage, true);
  if (item.state.usageRecorded) {
    await saveState(runtime.paths, item);
  }
};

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
  if (!status) {
    await reap(runtime, item);
  }

  await bestEffort(
    runtime,
    { what: "return the job's login", jobId: item.id },
    () => returnLogin(runtime, item)
  );
  await removeCredentials(runtime, item);
  await recordUsage(runtime, item, status);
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

/**
 * Saves writable branches and reports unsaved detached changes in metadata.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Record<string, unknown>} metadata - The job's result metadata,
 * changed in place
 * @returns {Promise<string | undefined>} Fatal security failure, if any
 */
const saveBranch = async (runtime, item, metadata) => {
  const { workspace, job } = item.state;
  if (
    !workspace ||
    (job.mode === 'ro' && (!workspace.isGit || workspace.branch))
  ) {
    return;
  }

  const settings = await runtime.ctx.services.settings.get('executor');
  let git;
  try {
    if (workspace.branch) {
      git = await commitAndPush(runtime, item, settings);
    } else {
      git = await runtime.workspaces.finalize({
        workspace,
        job,
        push: false,
        gitUser: settings.gitUser,
        signing: null,
        pushEnv: {},
      });
    }
  } catch (error) {
    git = {
      commit: null,
      commits: 0,
      committed: false,
      pushed: false,
      error: `no git credentials for this job: ${scrubText(/** @type {Error} */ (error).message)}`,
    };
  }
  const gitError = git.error
    ? scrubText(git.error, Infinity, item.token)
    : null;
  if (job.mode === 'rw') {
    Object.assign(metadata, {
      repositoryIdentity: workspace.repositoryIdentity,
      commit: git.commit,
      subjectBody: git.subjectBody,
      issueText: git.issueText,
      commits: git.commits,
      diffStat: git.diffStat,
      testsOnlyFix: git.testsOnlyFix ?? false,
      replay: git.replay,
      committed: git.committed,
      pushed: git.pushed,
      pushSkipped:
        item.state.localBranches && !git.error && git.commits > 0
          ? 'project-disabled'
          : null,
    });
  }
  // Null, not absent: completing merges into the old metadata, so a clean
  // run must overwrite the error an earlier one left.
  metadata.gitError = gitError;

  return reportBranchError(runtime, item, gitError, git.securityAlert);
};

/** Recheck the target after the agent and its checks have stopped.
 * @param {ExecutorRuntime} runtime - Executor
 * @param {TrackedJob} item - Job holding the worktree */
async function completionBaseError(runtime, item) {
  const { workspace, job } = item.state;
  if (
    !workspace?.isGit ||
    !job.project ||
    job.mode !== 'rw' ||
    isIntegration(job) ||
    !runtime.workspaces.refreshBase ||
    !['path', 'git'].includes(job.project.sourceKind)
  ) {
    return null;
  }
  try {
    let transport;
    if (workspace.remote) {
      const grant = await runtime.git.grant(item, 'job');
      transport = await prepareTransport(runtime.paths.home, grant.transport);
    }
    try {
      const base = await runtime.workspaces.refreshBase(
        workspace,
        job,
        job.project,
        transport?.env ?? {}
      );
      return base
        ? {
            error: `${staleBase} (${base}). Recheck work on the updated base.`,
            baseMoved: true,
          }
        : null;
    } finally {
      await transport?.dispose();
    }
  } catch (error) {
    return { error: `Could not refresh the job base: ${scrubError(error)}` };
  }
}

/** @param {TrackedJob} item - Job
 * @param {JobStatus} status - Wrapper result
 * @param {Record<string,unknown>} metadata - Completion evidence */
function recordMetadata(item, status, metadata) {
  item.state.model = status.usage.at(-1)?.model ?? item.state.model;
  metadata.model = item.state.model;
  if (item.state.job.kind === 'review') {
    metadata.reviewFiles = item.state.workspace?.reviewFiles ?? null;
    metadata.reviewAccountId = item.state.accountId;
  }

  const job = item.state.job;
  metadata.baseCommit =
    integrationBase(job) || item.state.workspace?.baseCommit;
  metadata.mergeBranch = item.state.workspace?.branch;
  metadata.mergeSource = createHash('sha256')
    .update(item.state.job.project?.source ?? '')
    .digest('hex');
  metadata.mergeReport = status.mergeReport;
  metadata.gatePassed = status.gatePassed ?? false;
}

/**
 * Saves the branch and completes the job.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ status: JobStatus, metadata: Record<string, unknown> }} outcome
 * - Its status and result metadata
 * @returns {Promise<boolean>} Whether the result was recorded (false: the next
 * start does it)
 */
const succeed = async (runtime, item, { status, metadata }) => {
  recordMetadata(item, status, metadata);
  const baseError = await completionBaseError(runtime, item);
  if (baseError) {
    await releaseGit(runtime, item);
    return settle(runtime, item, usage =>
      runtime.queue.fail(item.id, item.token, {
        ...usage,
        ...baseError,
        retryable: true,
      })
    );
  }
  let error = generatorError(item, status);
  if (!error) {
    error = await saveBranch(runtime, item, metadata);
  }
  if (error) {
    await releaseGit(runtime, item);
    return settle(runtime, item, usage =>
      runtime.queue.fail(item.id, item.token, {
        ...usage,
        error,
        retryable: false,
        exitCode: 0,
        memory: {
          peak: Math.max(status.memoryPeak ?? 0, item.memoryPeak ?? 0),
          oom: false,
        },
      })
    );
  }
  await deliverBranch(runtime, item, metadata);
  await proposeSourceWrite(runtime, item, metadata);
  await releaseGit(runtime, item);
  const result = integrationResult(item, metadata) ?? status.resultText;
  const done = await settle(runtime, item, usage =>
    runtime.queue.complete(item.id, item.token, {
      ...usage,
      exitCode: 0,
      resultSummary: result.trim().slice(0, SUMMARY_CHARS) || null,
      resultText: result,
      metadata,
      memory: {
        peak: Math.max(status.memoryPeak ?? 0, item.memoryPeak ?? 0),
        oom: false,
      },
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
 * The agent has exited (status.json written, or the process is gone): record,
 * repair, commit, push, settle. A job whose result could not be recorded before
 * the daemon stopped stays on disk for the next start.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
export const finish = async (runtime, item) => {
  if (item.finishing) {
    return;
  }

  item.finishing = true;
  /** @type {Record<string, unknown>} */
  const metadata = {};
  let recorded = true;
  try {
    const status = await readStatus(runtime.paths, item);
    // Keep the wrapper status and lease if even the retry store fails.
    recorded = !status?.usage.length || item.state.usageRecorded;
    await afterExit(runtime, item, status);
    recorded = true;

    if (item.stopping === 'cancelled' || item.stopping === 'lost') {
      await releaseGit(runtime, item);
      runtime.log.info(
        { jobId: item.id, reason: item.stopping },
        'job stopped'
      );

      return;
    }

    const { state } = item;
    Object.assign(metadata, {
      accountId: state.accountId,
      model: state.model,
      sessionId: status?.sessionId ?? null,
      launcher: state.launcher,
      worktree: state.workspace?.cwd ?? null,
    });

    if (succeeded(item, status)) {
      recorded = await succeed(runtime, item, { status, metadata });
    } else {
      await releaseGit(runtime, item);
      recorded = await fail(runtime, item, status);
    }
  } catch (error) {
    await finishFailed(runtime, item, { error, metadata });
  } finally {
    if (recorded) {
      await cleanup(runtime, item);
    } else {
      runtime.release(item);
    }
  }
};

/** @param {TrackedJob} item - Completed executor work
 * @param {Record<string, unknown>} metadata - Git outcome */
function integrationResult(item, metadata) {
  const { job } = item.state;
  if (job.createdBy === 'merge-queue' && job.metadata.deterministic === true) {
    if (metadata.gitError) {
      return String(metadata.gitError);
    }
    if (
      /** @type {import('./conflict-hunks.mjs').ReplayReport|undefined} */ (
        metadata.replay
      )?.hunks.some(h => h.resolution === undefined)
    ) {
      return 'CONFLICT';
    }
    return metadata.committed
      ? 'INTEGRATED'
      : 'INTEGRATED\nEQUIVALENCE: COMPLETE';
  }
}

/** The failed regeneration command, which its job reports instead of a branch.
 * @param {TrackedJob} item - Active job
 * @param {JobStatus} status - Command results
 * @returns {string | undefined} Reason, if any command failed */
function generatorError(item, status) {
  const { createdBy, metadata } = item.state.job;
  if (createdBy !== 'merge-queue' || !metadata?.generateFrom) {
    return;
  }
  const report = status.mergeReport ?? [];
  const { checks } = metadata;
  const failed = report.findIndex(result => result !== 'ok');
  if (failed !== -1) {
    const command = scrubText(checks[failed]?.join(' ') ?? '');
    const code = report[failed].split('-', 1)[0];
    return `Regeneration failed: ${command} (exit code ${code})`;
  }
  if (!report.length || report.length !== checks.length) {
    return 'Regeneration failed: missing command results';
  }
}
