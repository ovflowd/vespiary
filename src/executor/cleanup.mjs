import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { ACCOUNT_DIR } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { bestEffort } from './runtime.mjs';
import { stateFile } from './state.mjs';

/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * Remove credentials after login refresh, retrying during final cleanup.
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - Finished agent
 */
export const removeCredentials = async (runtime, item) => {
  const jobId = item.id;
  const files = runtime.paths.job(jobId);
  for (const file of item.state.secretFiles) {
    await bestEffort(
      runtime,
      { what: 'remove a credentials file', jobId },
      () => rm(file, { force: true })
    );
  }

  if (item.state.lentLogin) {
    await bestEffort(
      runtime,
      { what: "remove the job's account home", jobId },
      () => rm(join(files.dir, ACCOUNT_DIR), { recursive: true, force: true })
    );
  }
};

/**
 * Removes what a job leaves behind on this node (credential files, its account
 * home, scratch, its state), revokes its token and releases its slot. Each step
 * is best effort.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
export const cleanup = async (runtime, item) => {
  const files = runtime.paths.job(item.id);
  const jobId = item.id;
  await removeCredentials(runtime, item);
  await bestEffort(
    runtime,
    { what: 'remove the scratch directory', jobId },
    () => rm(files.scratch, { recursive: true, force: true })
  );
  await bestEffort(runtime, { what: 'remove the job state', jobId }, () =>
    rm(stateFile(runtime.paths, jobId), { force: true })
  );
  const { tokenId } = item.state;
  if (tokenId) {
    await bestEffort(runtime, { what: 'revoke the job token', jobId }, () =>
      runtime.ctx.services.tokens.revoke(tokenId)
    );
  }

  runtime.release(item);
};

/**
 * Fails a job that could not be prepared (retryable unless it can never run)
 * and cleans up after it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {unknown} error - What went wrong
 * @returns {Promise<void>}
 */
export const failPreparation = async (runtime, item, error) => {
  const permanent = error instanceof PermanentJobError;
  const message = /** @type {Error} */ (error)?.message ?? String(error);
  runtime.log.warn(
    { jobId: item.id, err: error },
    permanent ? 'job cannot run' : 'job preparation failed'
  );

  try {
    await runtime.queue.fail(item.id, item.token, {
      error: message,
      retryable: !permanent,
    });
  } catch (failError) {
    runtime.log.warn(
      { jobId: item.id, err: failError },
      'could not record the failure (lease lost?)'
    );
  }

  await cleanup(runtime, item);
};
