import { join } from 'node:path';

import { getRemoteQueue } from '#cluster/queue.mjs';
import { conflict, isVespiaryError } from '#core/errors.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { jobBranchOwner, watchPush } from '#git/branches/ownership.mjs';
import { needsCredential } from '#git/credential-wait.mjs';
import { deliver, SHORT_CHECKS_ONLY } from '#git/delivery.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { watchLandings } from '#git/queue/publications.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { leavesDrafts } from '#services/job-model.mjs';
import { isStoreAway } from '#store/errors.mjs';
import { readPush } from '#web/lib/push-outcome.mjs';

import { errorKind } from './failure-kind.mjs';
import { recordFinal } from './final-commits.mjs';
import { commitAccess } from './git-access/commit-token.mjs';
import {
  candidateGrant,
  commitSigner,
  grantSigningConfig,
  UNSIGNED,
} from './git-access/signing.mjs';
import { isCheckRun, isIntegration } from './integration-job.mjs';
import { named } from './landing-rule.mjs';
import { bestEffort } from './runtime.mjs';
import { pushAccess, savedNotice, uncommittedNotice } from './unpushed.mjs';
/** @import {GitGrant} from '#git/types.d.ts' */
/** @import {Failure, ExecutorSettings, ExecutorRuntime, TrackedJob, Workspace, FinalizeInput, FinalizeResult} from './types.d.ts' */
/** @typedef {Pick<FinalizeInput,'signing'|'seal'> & {access?:Awaited<ReturnType<typeof commitAccess>>}} CommitSetup */

const PUSH_CREDENTIAL_RETRIES = 4;

/** Only a pinned commit can delay completion for a credential or the store. */
export class PendingPush extends Error {}

/** @typedef {{reason:string,credential:boolean}} Offline */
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
 * @param {Offline} [unasked] - Why the host could not be asked before
 * @returns {Promise<(Awaited<ReturnType<typeof pushAccess>> & { offline?: Offline }) | {saved: FinalizeResult}>}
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
      if (isStoreAway(error)) {
        throw error;
      }
      offline = {
        reason: scrubError(error, 1000),
        credential: needsCredential(error),
      };
    }
  }
  const { pendingPush } = item.state;
  if (pendingPush) {
    return {
      saved: publicationResult(runtime, item, { ...pendingPush }, offline),
    };
  }
  const grant = await runtime.git.grant(item, 'commit');
  const transport = await prepareTransport(home, null);
  return { grant, transport, offline };
};

/** Wait for a credential or the store only after Git has pinned work to publish.
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - Finished job
 * @param {FinalizeResult} result - What Git saved
 * @param {Offline} [offline] - Why publication could not start
 * @returns {FinalizeResult} Outcome for the queue
 */
const publicationResult = (runtime, item, result, offline) => {
  const { job, push } = item.state;
  if (
    !push ||
    !result.commit ||
    !result.commits ||
    result.pushed ||
    result.securityAlert
  ) {
    return result;
  }
  if (result.storeAway) {
    item.state.pendingPush = { ...result, storeAway: undefined };
    throw new PendingPush('the database is away');
  }
  const retries = item.state.pushCredentialRetries ?? 0;
  if (
    offline?.credential &&
    !result.error &&
    retries < PUSH_CREDENTIAL_RETRIES
  ) {
    item.state.pushCredentialRetries = retries + 1;
    item.state.pendingPush = result;
    throw new PendingPush(offline.reason);
  }
  const reason = [offline?.reason, result.error].filter(Boolean).join('. ');
  if (reason) {
    // The queue reads the bare reason to decide on another integration.
    result.error = isIntegration(job)
      ? reason
      : savedNotice(runtime.ctx, reason);
  }
  return result;
};

/**
 * How a job's commits get their name and signature. Vespiary writes the final
 * ones in this process. Where a job signs its own, Git runs a program that
 * asks for the signature.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - Its grant
 * @param {{ legacy: ExecutorSettings['signing'], fetched: boolean }} node - The
 * node's own signing, and whether it just asked the Git host
 * @returns {Promise<CommitSetup>} The setup
 */
const commitSetup = async (runtime, item, grant, { legacy, fetched }) => {
  if (!leavesDrafts(item.state.job)) {
    const signing = await grantSigningConfig(runtime, grant, legacy);
    const held = grant.signing?.kind === 'ssh' || grant.signing?.kind === 'gpg';
    const access = await commitAccess(runtime, item, held);
    return { signing, access };
  }
  const sign = await commitSigner(runtime, item, grant, legacy);
  if (!sign && !grant.identity) {
    // Nothing to add, so the drafts are the final commits.
    return { signing: null };
  }
  /** Neither a cancelled job nor a lost lease gets more signatures. */
  const check = () => {
    if (item.stopping) {
      const why = item.stopping === 'lost' ? 'lost its lease' : 'was stopped';
      throw conflict(`job ${item.id} ${why}`);
    }
  };
  /**
   * @param {string} commit - The newest final commit
   * @returns {Promise<void>} Settles once the commit is recorded.
   */
  const record = commit => recordFinal(runtime, item, { commit });
  return {
    signing: sign ? UNSIGNED : null,
    seal: { sign, fetched, check, record },
  };
};

/**
 * What Vespiary knows of the repository's branches. Only the primary's store
 * has it, so a satellite asks the primary for confirmed landings and goes
 * without the rest.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - Its grant
 * @returns {Pick<FinalizeInput,'owner'|'names'|'landings'|'observe'>} The records
 */
const branchRecords = (runtime, item, grant) => {
  const { services, config, clock } = runtime.ctx;
  const { job } = item.state;
  const satellite = config.cluster.mode === 'satellite';
  const remote = getRemoteQueue(runtime.ctx);
  return {
    owner: jobBranchOwner(services.kv, job.projectId, item.id),
    names: satellite ? undefined : { services, job, identity: grant.identity },
    landings: watchLandings(
      services.kv,
      job.projectId,
      grant.pushProject,
      remote ? () => remote.gitPublications(item.id, item.token) : undefined
    ),
    observe: satellite
      ? undefined
      : watchPush(
          services,
          {
            projectId: job.projectId,
            jobId: item.id,
            now: clock.now.bind(clock),
          },
          grant
        ),
  };
};

/**
 * Commits as the job's git profile (else `executor.gitUser`) and pushes with
 * its account. When the host cannot be asked, the commit stays on this node.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {ExecutorSettings} settings - The `executor` settings
 * @param {Offline} [unasked] - Why the target could not be checked
 * @returns {Promise<FinalizeResult>} What was committed and pushed
 */
const commitAndPush = async (runtime, item, settings, unasked) => {
  const { workspace, job, push, pendingPush } = item.state;
  const final = await finalAccess(runtime, item, unasked);
  if ('saved' in final) {
    return final.saved;
  }
  const { transport, offline } = final;
  /** @type {CommitSetup | undefined} */
  let setup;
  try {
    const grant = await candidateGrant(item, final.grant, settings.signing);
    setup = await commitSetup(runtime, item, grant, {
      legacy: settings.signing,
      fetched: !unasked,
    });
    const result = await runtime.workspaces.finalize({
      workspace: /** @type {Workspace} */ (workspace),
      project: grant.pushProject,
      ...branchRecords(runtime, item, grant),
      account: grant.transport,
      job,
      push: push && !offline,
      pin: push,
      pendingPush,
      retryPush: runtime.ctx.config.cluster.mode === 'satellite',
      branchRules: grant.branchRules,
      messagePath: join(runtime.paths.job(item.id).scratch, 'commit-message'),
      trailers: job.project?.providerOverrides.commitTrailers,
      model: item.state.model,
      gitUser: grant.identity ?? settings.gitUser,
      signing: setup.signing,
      seal: setup.seal,
      commitEnv: setup.access?.env,
      pushEnv: { ...runtime.gitEnvironment, ...transport.env },
    });

    return publicationResult(runtime, item, result, offline);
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
      async () => setup?.access?.revoke()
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
 * @param {Offline} [unasked] - Why the target could not be checked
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
    if (error instanceof PendingPush || isStoreAway(error)) {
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
  testsKept: git.testsKept ?? false,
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
 * @param {Offline} [unasked] - Why the target could not be checked
 * @returns {Promise<Failure | undefined>} Why the job cannot succeed: its work
 * has no commit, or its push changed a protected ref
 */
export const saveBranch = async (runtime, item, metadata, unasked) => {
  const { workspace, job } = item.state;
  // What checks leave in their checkout is nobody's work.
  if (
    !workspace ||
    isCheckRun(job) ||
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
      if (item.stopping === 'lost') {
        // The queue can still answer again, and nobody has to fix anything.
        return { error: gitError, retryable: true };
      }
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

/** @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Finished job
 * @param {string[]} [conflicts] - Paths conflicting with the new target */
export async function warnConflicts(runtime, item, conflicts) {
  if (conflicts) {
    await alert(
      runtime,
      item.id,
      `The work is finished, but its branch conflicts with the target in ${named(conflicts)}.`,
      'branch.conflict'
    );
  }
}
