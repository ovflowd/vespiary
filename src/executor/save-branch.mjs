import { join } from 'node:path';

import { scrubError } from '#core/scrub.mjs';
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

    if (
      result.createdBranch &&
      grant.pushProject?.sourceKind === 'git' &&
      runtime.ctx.config.cluster.mode !== 'satellite'
    ) {
      const receipt = {
        source: grant.pushProject.source,
        branch: result.createdBranch,
        commit: result.commit,
        jobId: item.id,
      };
      await bestEffort(
        runtime,
        { what: 'record job branch creation', jobId: item.id },
        () =>
          runtime.ctx.services.kv.set(
            'git-created',
            JSON.stringify([job.projectId, receipt.source, receipt.branch]),
            receipt
          )
      );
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
