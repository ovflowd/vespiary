import { rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { needsCredential } from '#git/credential-wait.mjs';

import { collectCalls } from './catalog.mjs';
import { FIX_ACCOUNT_DIR, ACCOUNT_DIR } from './constants.mjs';
import { noteRoom } from './disk-room.mjs';
import {
  AccountHoldError,
  DamagedCloneError,
  PermanentJobError,
} from './errors.mjs';
import { errorKind } from './failure-kind.mjs';
import { requestAgent } from './isolation.mjs';
import { jailBroke } from './jail-health.mjs';
import { LauncherAway } from './launcher-health.mjs';
import { removeTree } from './remove-tree.mjs';
import { parentReview } from './review-export.mjs';
import { readsHistory, removeHistory } from './review-history.mjs';
import { clearReviews } from './review-scratch.mjs';
import { bestEffort } from './runtime.mjs';
import { stateDir, stateFile } from './state.mjs';

/** @import { FailureKind } from '#services/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * Keep a daemon-owned retry marker independent of the next lease's state.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} jobId - Review job
 * @param {string} attempt - Daemon-generated attempt UUID
 * @returns {Promise<void>}
 */
export const removeReview = async (runtime, jobId, attempt) => {
  const marker = join(stateDir(runtime.paths), `${jobId}.${attempt}.review`);
  try {
    if (runtime.isolation) {
      await requestAgent(runtime.isolation.socket, {
        op: 'clearReviews',
        jobId,
        attempt,
      });
    } else {
      await clearReviews(runtime.paths.job(jobId).dir, attempt);
    }
  } catch (error) {
    const text = `Job ${jobId}: review scratch cleanup failed. Staged credentials may remain.`;
    runtime.log.warn({ jobId, attempt, err: error }, text);
    await bestEffort(
      runtime,
      { what: 'raise review cleanup alert', jobId },
      () =>
        runtime.ctx.services.eventsLog.append('alert', {
          subject: { kind: 'job', id: jobId },
          data: { level: 'warn', kind: 'job', jobId, text },
        })
    );
    await writeFile(marker, '');

    return;
  }
  await rm(marker, { force: true });
};

/**
 * Remove credentials after login refresh, retrying during final cleanup. A file
 * in a directory of the job's goes with that directory: by now a job can have put
 * a link at its name.
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - Finished agent
 */
export const removeCredentials = async (runtime, item) => {
  const jobId = item.id;
  const files = runtime.paths.job(jobId);
  const direct = item.state.secretFiles.filter(
    file => dirname(file) === files.dir
  );
  for (const file of direct) {
    await bestEffort(
      runtime,
      { what: 'remove a credentials file', jobId },
      () => rm(file, { force: true })
    );
  }

  if (item.state.fixLogin) {
    await bestEffort(
      runtime,
      { what: 'remove the first fix account home', jobId },
      () => removeTree(join(files.dir, FIX_ACCOUNT_DIR))
    );
  }
  if (item.state.lentLogin) {
    await bestEffort(
      runtime,
      { what: "remove the job's account home", jobId },
      () => removeTree(join(files.dir, ACCOUNT_DIR))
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
  if (item.state.catalogRoot) {
    await bestEffort(runtime, { what: 'record MCP calls', jobId }, () =>
      collectCalls(runtime, item)
    );
  }
  await removeCredentials(runtime, item);
  await bestEffort(
    runtime,
    { what: 'remove the scratch directory', jobId },
    () => removeTree(files.scratch)
  );
  if (readsHistory(item.state.job)) {
    await bestEffort(
      runtime,
      { what: "remove the review's repository", jobId },
      () => removeHistory(files.dir, item.state.workspace)
    );
  }
  await bestEffort(
    runtime,
    { what: 'remove the job state', jobId },
    async () => {
      if (parentReview(item.state.job)) {
        await removeReview(runtime, jobId, item.state.attempt);
      }
      await rm(stateFile(runtime.paths, jobId), { force: true });
    }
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
 * @param {unknown} error - What stopped a job from starting
 * @param {FailureKind | undefined} known - What the error or the node tells
 * @returns {FailureKind} The kind the queue keeps
 */
const preparationKind = (error, known) => {
  if (needsCredential(error)) {
    return 'git-credentials';
  }
  return known ?? (error instanceof PermanentJobError ? 'refused' : 'start');
};

/**
 * Fails a job that could not be prepared (retryable unless it can never run)
 * and cleans up after it. It keeps its attempt where the node could not start
 * any job: the Git jail does not work, or the agent launcher is away. So it
 * does where the node's clone is damaged.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {unknown} error - What went wrong
 * @param {FailureKind} [kind] - What ended it, if the error does not tell
 * @returns {Promise<void>}
 */
export const failPreparation = async (runtime, item, error, kind) => {
  const permanent = error instanceof PermanentJobError;
  const message = /** @type {Error} */ (error)?.message ?? String(error);
  runtime.log.warn(
    { jobId: item.id, err: error },
    permanent ? 'job cannot run' : 'job preparation failed'
  );

  const broke = await jailBroke(runtime, error);
  const full = await noteRoom(runtime, item);
  const unstarted = full && !permanent ? 'disk' : undefined;
  // None says anything about the job, which waits for the node instead.
  const waits =
    broke ||
    Boolean(unstarted) ||
    error instanceof LauncherAway ||
    error instanceof DamagedCloneError;
  try {
    await runtime.queue.fail(item.id, item.token, {
      error: message,
      kind: preparationKind(error, kind ?? errorKind(error) ?? unstarted),
      retryable: !permanent,
      ...((waits || error instanceof AccountHoldError) && {
        usageLimited: { availableAt: runtime.ctx.clock.now() },
      }),
    });
  } catch (failError) {
    runtime.log.warn(
      { jobId: item.id, err: failError },
      'could not record the failure (lease lost?)'
    );
  }

  await cleanup(runtime, item);
};
