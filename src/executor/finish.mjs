import { isVespiaryError } from '#core/errors.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { prepareTransport } from '#git/transport.mjs';
import {
  MODEL_REJECTION,
  cooldownUntil,
  SHORT_RATE_LIMIT_PATTERN,
  usageLimitOf,
} from '#providers/limits.mjs';

import { returnLogin } from './account-lending.mjs';
import { cleanup } from './cleanup.mjs';
import { RATE_LIMIT_NOTE_CHARS, SUMMARY_CHARS } from './constants.mjs';
import { describeFailure, failureLog } from './failure.mjs';
import { commitAccess, grantSigningConfig } from './git-access.mjs';
import { readStatus } from './job-files.mjs';
import { reap } from './reap.mjs';
import { causedExit, wrapperOom } from './resource-events.mjs';
import { bestEffort } from './runtime.mjs';
import { settle } from './settle.mjs';
import { proposeSourceWrite } from './sources.mjs';
import { saveState } from './state.mjs';

/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/**
 * @import {
 *   ExecutorRuntime,
 *   FinalizeResult,
 *   JobStatus,
 *   TrackedJob,
 *   Workspace,
 * } from './types.d.ts'
 */
/** @typedef {Settings['executor']} ExecutorSettings */

/**
 * Raises a warning alert about a job on the events log.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} jobId - The job
 * @param {string} text - The alert
 * @returns {Promise<void>}
 */
const alert = async (runtime, jobId, text) => {
  try {
    await runtime.ctx.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: jobId },
      data: { level: 'warn', kind: 'job', jobId, text },
    });
  } catch (error) {
    runtime.log.warn({ err: scrubError(error) }, 'could not raise alert');
  }
};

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

  const { state } = item;
  for (const [index, entry] of status.usage.entries()) {
    const row = {
      ...entry,
      // A crash between recording and saving `usageRecorded` replays these with
      // the same keys.
      key: `${item.id}:${state.attempt}:${index}`,
      jobId: item.id,
      provider: state.job.provider,
      accountId: state.accountId,
      model: entry.model ?? state.model,
      role: /** @type {const} */ ('swarm'),
      nodeId: runtime.ctx.nodeId,
    };
    await bestEffort(runtime, { what: 'record usage', jobId: item.id }, () =>
      runtime.usage.record(row)
    );
  }

  state.usageRecorded = true;
  await saveState(runtime.paths, item);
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
 * Commits as the job's git profile (else `executor.gitUser`) and pushes with
 * its account, from a grant asked for now: a short-lived token minted at
 * the start may have expired while the agent ran.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {ExecutorSettings} settings - The `executor` settings
 * @returns {Promise<FinalizeResult>} What was committed and pushed
 */
const commitAndPush = async (runtime, item, settings) => {
  const { workspace, job, push } = item.state;
  const grant = await runtime.git.grant(item, 'push');
  const signing = await grantSigningConfig(runtime, grant, settings.signing);
  const held = grant.signing?.kind === 'ssh' || grant.signing?.kind === 'gpg';
  const access = await commitAccess(runtime, item, held);
  const transport = await prepareTransport(runtime.paths.home, grant.transport);
  try {
    const result = await runtime.workspaces.finalize({
      workspace: /** @type {Workspace} */ (workspace),
      project: grant.pushProject,
      account: grant.transport,
      job,
      push,
      gitUser: grant.identity ?? settings.gitUser,
      signing,
      commitEnv: access.env,
      pushEnv: { ...runtime.gitEnvironment, ...transport.env },
    });

    return result;
  } finally {
    await transport.dispose();
    await bestEffort(
      runtime,
      { what: 'revoke the commit token', jobId: item.id },
      access.revoke
    );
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
 * @returns {Promise<void>}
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
      error: `no git credentials for this job: ${/** @type {Error} */ (error).message}`,
    };
  }
  const gitError = git.error
    ? scrubText(git.error, Infinity, item.token)
    : null;
  if (job.mode === 'rw') {
    Object.assign(metadata, {
      repositoryIdentity: workspace.repositoryIdentity ?? null,
      commit: git.commit,
      commits: git.commits,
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

  if (gitError) {
    const text = `Job ${item.id} finished, but its branch was not saved: ${gitError}`;
    await alert(runtime, item.id, text);
  }
};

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
  await saveBranch(runtime, item, metadata);
  await proposeSourceWrite(runtime, item, metadata);
  await releaseGit(runtime, item);
  const result = status.resultText;
  const done = await settle(runtime, item, () =>
    runtime.queue.complete(item.id, item.token, {
      exitCode: 0,
      resultSummary: result.trim().slice(0, SUMMARY_CHARS) || null,
      resultText: result,
      metadata,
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
 * Rules the job's account out after a limit: until the reset on a usage limit,
 * for the short cooldown on a rate limit.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ failure: string, output: string, limit: UsageLimit | null, now: number }}
 * failed - Why it failed, the output that said so, the usage limit if it was
 * one, and the time
 * @returns {Promise<void>}
 */
const coolAccount = async (runtime, item, { failure, output, limit, now }) => {
  const { accountId } = item.state;
  if (!accountId) {
    return;
  }

  const { accounts } = runtime.ctx.services;
  if (limit) {
    await bestEffort(
      runtime,
      { what: 'mark the account usage limited', jobId: item.id },
      () =>
        accounts.setCooldown(accountId, {
          until: cooldownUntil(limit, now),
          error: `usage limit: ${scrubText(limit.text, RATE_LIMIT_NOTE_CHARS, item.token)}`,
        })
    );
  } else if (SHORT_RATE_LIMIT_PATTERN.test(output)) {
    await bestEffort(
      runtime,
      { what: 'mark the account rate limited', jobId: item.id },
      () =>
        accounts.setError(
          accountId,
          `rate limited: ${scrubText(failure, RATE_LIMIT_NOTE_CHARS)}`
        )
    );
  }
};

/**
 * Fails the job (retryable unless it timed out or its agent could not start),
 * cooling its account down after a rate or usage limit. A usage limit is the
 * account's, not the job's: the job goes back to the queue without using up an
 * attempt, and waits there while no account of its provider is free.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<boolean>} Whether the failure was recorded (false: the next
 * start does it)
 */
const fail = async (runtime, item, status) => {
  const { text: stderrTail } = await failureLog(
    runtime.paths.job(item.id),
    status
  );
  const events = new Set(
    [status?.resourceError, item.resourceError].flatMap(
      value => value?.split(', ') ?? []
    )
  );
  let killed = false;
  if (!item.stopping && !status) {
    killed = await wrapperOom(item);
  }
  const resource = item.stopping
    ? null
    : [...events].find(event => causedExit(event, status, stderrTail, killed));
  const context = events.size ? ` (unit event: ${[...events].join(', ')})` : '';
  const diagnosis = describeFailure(item, status, stderrTail);
  const message = resource ?? diagnosis + context;
  const failure = scrubText(message, Infinity, item.token);
  const output = `${diagnosis}\n${stderrTail}`;
  const now = runtime.ctx.clock.now();
  const agentFailed = !resource && status && item.stopping === null;
  const limit = agentFailed ? usageLimitOf(output, now) : null;
  if (!resource) {
    await coolAccount(runtime, item, { failure, output, limit, now });
  }

  const done = await settle(runtime, item, () =>
    runtime.queue.fail(item.id, item.token, {
      error: failure,
      modelRejected: Boolean(
        agentFailed &&
        status.reason !== 'setup-error' &&
        MODEL_REJECTION.test(output)
      ),
      retryable:
        !resource &&
        item.stopping !== 'timeout' &&
        status?.reason !== 'spawn-error',
      exitCode: status?.exitCode ?? null,
      // Without an account to cool down, the job itself waits for the reset.
      ...(limit && {
        usageLimited: {
          availableAt: item.state.accountId ? now : cooldownUntil(limit, now),
        },
      }),
    })
  );
  runtime.log.warn({ jobId: item.id, error: failure }, 'job failed');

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
    await afterExit(runtime, item, status);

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
