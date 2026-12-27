import { join } from 'node:path';

import { isVespiaryError } from '#core/errors.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { watchPush } from '#git/branches/ownership.mjs';
import { needsCredential } from '#git/credential-wait.mjs';
import { deliver, SHORT_CHECKS_ONLY } from '#git/delivery.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { readPush } from '#web/lib/push-outcome.mjs';

import { errorKind } from './failure-kind.mjs';
import { commitAccess } from './git-access/commit-token.mjs';
import { candidateGrant, grantSigningConfig } from './git-access/signing.mjs';
import { isIntegration } from './integration-job.mjs';
import { bestEffort } from './runtime.mjs';
import { pushAccess, savedNotice, uncommittedNotice } from './unpushed.mjs';
/** @import {Failure, ExecutorSettings, ExecutorRuntime, TrackedJob, Workspace, FinalizeResult} from './types.d.ts' */
/**
 * Raises an alert about a job on the events log.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} jobId - The job
 * @param {string} text - The alert
 * @param {string} [kind] - Branch or verification failure
 * @returns {Promise<void>}
 */
export const alert = async (runtime, jobId, text, kind = 'job') => {
  try {
    await runtime.ctx.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: jobId },
      data: {
        level: kind === 'security' ? 'error' : 'warn',
        kind,
        jobId,
        text,
      },
    });
  } catch (error) {
    runtime.log.warn({ err: scrubError(error) }, 'could not raise alert');
  }
};

/**
 * What the last commit is made and pushed with, asked for now: a short-lived
 * token minted at the start may have expired while the agent ran. The name and
 * the signature need no login, so a failed one never holds up the commit.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {string} [unasked] - Why the host could not be asked before
 * @returns {Promise<Awaited<ReturnType<typeof pushAccess>> & { offline?: string }>}
 * The grant, its credential and why there is none
 */
const finalAccess = async (runtime, item, unasked) => {
  const { home } = runtime.paths;
  let offline = unasked;
  if (!offline) {
    try {
      const access = await pushAccess(home, () =>
        runtime.git.grant(item, 'push')
      );
      return access;
    } catch (error) {
      if (item.state.push && needsCredential(error)) {
        throw error;
      }
      offline = scrubError(error, 1000);
    }
  }
  const grant = await runtime.git.grant(item, 'commit');
  const transport = await prepareTransport(home, null);
  return { grant, transport, offline };
};

/**
 * Commits as the job's git profile (else `executor.gitUser`) and pushes with
 * its account. When the host cannot be asked, the commit stays on this node.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {ExecutorSettings} settings - The `executor` settings
 * @param {string} [unasked] - Why the target could not be checked
 * @returns {Promise<FinalizeResult>} What was committed and pushed
 */
const commitAndPush = async (runtime, item, settings, unasked) => {
  const { workspace, job, push } = item.state;
  const { transport, offline, ...final } = await finalAccess(
    runtime,
    item,
    unasked
  );
  /** @type {Awaited<ReturnType<typeof commitAccess>> | undefined} */
  let access;
  try {
    const grant = await candidateGrant(item, final.grant, settings.signing);
    const signing = await grantSigningConfig(runtime, grant, settings.signing);
    const held = grant.signing?.kind === 'ssh' || grant.signing?.kind === 'gpg';
    access = await commitAccess(runtime, item, held);
    const result = await runtime.workspaces.finalize({
      workspace: /** @type {Workspace} */ (workspace),
      project: grant.pushProject,
      observe:
        runtime.ctx.config.cluster.mode === 'satellite'
          ? undefined
          : watchPush(runtime.ctx.services, job.projectId, item.id, grant),
      account: grant.transport,
      job,
      push: push && !offline,
      pin: push,
      retryPush: runtime.ctx.config.cluster.mode === 'satellite',
      branchRules: grant.branchRules,
      messagePath: join(runtime.paths.job(item.id).scratch, 'commit-message'),
      trailers: job.project?.providerOverrides.commitTrailers,
      model: item.state.model,
      gitUser: grant.identity ?? settings.gitUser,
      signing,
      commitEnv: access.env,
      pushEnv: { ...runtime.gitEnvironment, ...transport.env },
    });

    const reason = [offline, result.error].filter(Boolean).join('. ');
    const saved = push && result.commit && result.commits > 0 && reason;
    // A push that changed a protected ref fails the job with its own words.
    if (saved && !result.pushed && !result.securityAlert) {
      // The queue reads the bare reason to decide on another integration.
      result.error = isIntegration(job)
        ? reason
        : savedNotice(runtime.ctx, reason);
    }
    return result;
  } finally {
    // Cleanup must never mask a protected-ref change reported by finalize.
    await bestEffort(
      runtime,
      { what: 'clean up the git transport', jobId: item.id },
      transport.dispose
    );
    await bestEffort(
      runtime,
      { what: 'revoke the commit token', jobId: item.id },
      async () => access?.revoke()
    );
  }
};

/**
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The job
 * @param {string|null} gitError - Scrubbed diagnostic
 * @param {boolean|undefined} security - Whether verification failed
 * @returns {Promise<string | undefined>}
 * The branch-delivery failure recorded in the result metadata.
 */
const reportBranchError = async (runtime, item, gitError, security) => {
  if (security && gitError) {
    runtime.log.error({ jobId: item.id }, gitError);
    await alert(runtime, item.id, `Job ${item.id}: ${gitError}`, 'security');
    return gitError;
  }
  if (gitError) {
    // The note about saved work already says that it was not pushed.
    const text = readPush({ pushError: gitError })?.node
      ? gitError
      : `Branch not pushed: ${gitError}`;
    await alert(runtime, item.id, text, 'branch.unsaved');
  }
};

/**
 * Commits and pushes a writable branch, or checks a detached checkout for
 * edits nobody saves.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Workspace} workspace - Its checkout
 * @param {string} [unasked] - Why the target could not be checked
 * @returns {Promise<FinalizeResult>} The outcome, also when Git never ran
 */
const finalize = async (runtime, item, workspace, unasked) => {
  const settings = await runtime.ctx.services.settings.get('executor');
  try {
    if (workspace.branch) {
      const saved = await commitAndPush(runtime, item, settings, unasked);
      return saved;
    }
    const checked = await runtime.workspaces.finalize({
      workspace,
      job: item.state.job,
      push: false,
      gitUser: settings.gitUser,
      signing: null,
      pushEnv: {},
    });
    return checked;
  } catch (error) {
    if (needsCredential(error)) {
      throw error;
    }
    return {
      commit: null,
      commits: 0,
      committed: false,
      pushed: false,
      retryable: true,
      failureKind: errorKind(error) ?? 'start',
      error: `Could not prepare the commit: ${scrubError(error, 1000)}`,
    };
  }
};

/**
 * What the job's page, its reviews and the merge queue read about its branch.
 *
 * @param {TrackedJob} item - The job
 * @param {FinalizeResult} git - What was committed and pushed
 * @returns {Record<string, unknown>} Result metadata
 */
const branchMetadata = ({ state }, git) => ({
  repositoryIdentity: state.workspace?.repositoryIdentity,
  commit: git.commit,
  mergeBranch: git.branch ?? state.workspace?.branch,
  landedTip: git.landedTip,
  leftBehindTip: git.leftBehindTip,
  subjectBody: git.subjectBody,
  issueText: git.issueText,
  commits: git.commits,
  diffStat: git.diffStat,
  testsOnlyFix: git.testsOnlyFix ?? false,
  replay: git.replay,
  committed: git.committed,
  pushed: git.pushed,
  pushSkipped:
    state.localBranches && !git.error && git.commits > 0
      ? 'project-disabled'
      : null,
});

/**
 * Saves writable branches and reports unsaved detached changes in metadata.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Record<string, unknown>} metadata - The job's result metadata,
 * changed in place
 * @param {string} [unasked] - Why the target could not be checked
 * @returns {Promise<Failure | undefined>} Why the job cannot succeed: its work
 * has no commit, or its push changed a protected ref
 */
export const saveBranch = async (runtime, item, metadata, unasked) => {
  const { workspace, job } = item.state;
  if (
    !workspace ||
    (job.mode === 'ro' && (!workspace.isGit || workspace.branch))
  ) {
    return;
  }

  const git = await finalize(runtime, item, workspace, unasked);
  const gitError = git.error
    ? scrubText(git.error, Infinity, item.token)
    : null;
  if (job.mode === 'rw') {
    if (gitError && !git.commit) {
      const error = git.kept
        ? uncommittedNotice(runtime.ctx, gitError, git.kept)
        : gitError;
      return {
        error,
        kind: git.failureKind,
        retryable: git.retryable ?? false,
      };
    }
    Object.assign(metadata, branchMetadata(item, git));
  }
  // Null, not absent: completing merges into the old metadata, so a clean
  // run must overwrite the error an earlier one left.
  metadata.gitError = gitError;

  const error = await reportBranchError(
    runtime,
    item,
    gitError,
    git.securityAlert
  );
  return error ? { error } : undefined;
};

/** Apply delivery policy after a successful push on the primary.
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Record<string, unknown>} metadata - Branch outcome
 */
export async function deliverBranch(runtime, item, metadata) {
  const branch = metadata.mergeBranch;
  if (
    typeof branch === 'string' &&
    metadata.pushed &&
    typeof metadata.commit === 'string' &&
    !isIntegration(item.state.job) &&
    runtime.ctx.config.cluster.mode !== 'satellite'
  ) {
    try {
      const pull = await deliver(
        { ...runtime.ctx, host: hostDeps(runtime.ctx) },
        item.state.job,
        branch,
        metadata.commit
      );
      if (pull) {
        metadata.pullRequest = pull;
      }
    } catch (error) {
      const short =
        isVespiaryError(error) && error.message === SHORT_CHECKS_ONLY;
      await alert(
        runtime,
        item.id,
        short
          ? SHORT_CHECKS_ONLY
          : 'Branch pushed. Git delivery failed. Check project policy, base and account permissions.'
      );
    }
  }
}
