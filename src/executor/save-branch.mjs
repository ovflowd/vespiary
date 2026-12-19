import { join } from 'node:path';

import { scrubError } from '#core/scrub.mjs';
import { deliver } from '#git/delivery.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { watchPush } from '#git/ownership.mjs';
import { prepareTransport } from '#git/transport.mjs';

import { commitAccess, grantSigningConfig } from './git-access.mjs';
import { bestEffort } from './runtime.mjs';
/** @import {ExecutorRuntime, TrackedJob, Workspace, FinalizeResult} from './types.d.ts' */
/** @typedef {import('#config/types.d.ts').Settings['executor']} ExecutorSettings */
/**
 * Raises an alert about a job on the events log.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} jobId - The job
 * @param {string} text - The alert
 * @param {boolean|undefined} security - Notify the owner immediately
 * @returns {Promise<void>}
 */
export const alert = async (runtime, jobId, text, security = false) => {
  try {
    await runtime.ctx.services.eventsLog.append('alert', {
      subject: { kind: 'job', id: jobId },
      data: {
        level: security ? 'error' : 'warn',
        kind: security ? 'security' : 'job',
        jobId,
        text,
      },
    });
  } catch (error) {
    runtime.log.warn({ err: scrubError(error) }, 'could not raise alert');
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
export const commitAndPush = async (runtime, item, settings) => {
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
      audit: runtime.ctx.services.audit,
      observe:
        runtime.ctx.config.cluster.mode === 'satellite'
          ? undefined
          : watchPush(runtime.ctx.services, job.projectId, item.id, grant),
      account: grant.transport,
      job,
      push,
      branchRules: grant.branchRules,
      messagePath: join(runtime.paths.job(item.id).scratch, 'commit-message'),
      trailers: job.project?.providerOverrides.commitTrailers,
      model: item.state.model,
      gitUser: grant.identity ?? settings.gitUser,
      signing,
      commitEnv: access.env,
      pushEnv: { ...runtime.gitEnvironment, ...transport.env },
    });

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
      access.revoke
    );
  }
};

/**
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The job
 * @param {string|null} gitError - Scrubbed diagnostic
 * @param {boolean|undefined} security - Whether verification failed
 */
export const reportBranchError = async (runtime, item, gitError, security) => {
  if (security && gitError) {
    runtime.log.error({ jobId: item.id }, gitError);
    await alert(runtime, item.id, `Job ${item.id}: ${gitError}`, true);
    return gitError;
  }
  if (gitError) {
    await alert(
      runtime,
      item.id,
      `Job ${item.id} finished, but its branch was not saved: ${gitError}`
    );
  }
};

/** Apply delivery policy after a successful push on the primary.
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Record<string, unknown>} metadata - Branch outcome
 */
export async function deliverBranch(runtime, item, metadata) {
  const branch = item.state.workspace?.branch;
  if (
    branch &&
    metadata.pushed &&
    typeof metadata.commit === 'string' &&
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
    } catch {
      await alert(
        runtime,
        item.id,
        'Branch pushed. Git delivery failed. Check project policy, base and account permissions.'
      );
    }
  }
}
