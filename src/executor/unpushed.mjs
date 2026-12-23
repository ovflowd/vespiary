import { conflict, hasErrorCode, unavailable } from '#core/errors.mjs';
import { scrubError } from '#core/scrub.mjs';
import { canAskAgain } from '#git/http.mjs';
import { prepareTransport } from '#git/transport.mjs';

import { retainWork } from './base-freshness.mjs';
import { recoveryName, recoveryRef } from './git.mjs';
import { isIntegration } from './integration-job.mjs';

/** @import { GitGrant } from '#git/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   FinalizeInput,
 *   FinalizeResult,
 *   GitOptions,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */

/**
 * The login a push uses. An expired login and a host that is away say nothing
 * about the branch, so it can be pushed unchanged later. A refusal is final.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {() => Promise<GitGrant>} ask - Requests the push grant
 * @returns {Promise<{ grant: GitGrant, transport: import('#git/transport.mjs').PreparedTransport }>}
 * The grant and its credential
 */
export const pushAccess = async (home, ask) => {
  try {
    const grant = await ask();
    const transport = await prepareTransport(home, grant.transport);
    return { grant, transport };
  } catch (error) {
    const reason = scrubError(error, 1000);
    throw canAskAgain(error)
      ? unavailable(reason, error)
      : conflict(reason, undefined, error);
  }
};

/**
 * Tells a login or host that gave no answer from a push that was refused. A
 * login the host accepted until the push itself may not write there.
 *
 * @param {unknown} error - Why a push failed
 * @returns {boolean} Whether the same push can work later
 */
export const unanswered = error =>
  hasErrorCode(error, 'E_UNAVAILABLE') ||
  /** @type {Error} */ (error).message.startsWith(
    'git transport failed: network error'
  );

/**
 * Git explains itself in several lines, some with a full stop.
 *
 * @param {string} reason - Scrubbed failure
 * @returns {string} One sentence
 */
const sentence = reason =>
  reason.trim().replaceAll(/\s+/g, ' ').replace(/\.*$/, '.');

/**
 * Says that finished work is safe, why it is not on the Git host and how it
 * gets there. A satellite's jobs are not in its own list, so only Git can push
 * them from there.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The node with the commit
 * @param {string} reason - Scrubbed failure
 * @returns {string} The note
 */
export const savedNotice = ({ config }, reason) => {
  const { mode, nodeName } = config.cluster;
  const next =
    mode === 'satellite' ? 'push the branch from that node' : 'retry the push';
  return `The work is saved on node ${nodeName} but not pushed: ${sentence(reason)} Sign in to the Git host again if the login stopped working, then ${next}.`;
};

/**
 * Says why finished work has no commit and where it is. An unsigned commit is
 * never the answer to a signer that failed.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The node with the work
 * @param {string} reason - Scrubbed failure
 * @param {string} ref - Recovery ref
 * @returns {string} The note
 */
export const uncommittedNotice = ({ config }, reason, ref) =>
  `The work is finished but could not be ${/sign[\s\S]*failed to write commit object/.test(reason) ? 'signed' : 'committed'}: ${sentence(reason)} It is kept on node ${config.cluster.nodeName} as ${ref}, unsigned. Fix the cause, then retry the job.`;

/**
 * Keeps what did not reach the remote until it does.
 *
 * @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - The finished job
 * @param {GitOptions} options - Its checkout
 * @param {FinalizeResult} result - Outcome, completed in place
 * @returns {Promise<void>}
 */
export const retain = async (context, input, options, result) => {
  const { job, push, pin = push, workspace } = input;
  if (result.commit) {
    if (result.commits > 0 && !result.pushed && pin) {
      const ref = await recoveryRef(options, job.id, result.commit);
      if (ref === null) {
        result.error = [result.error, 'Could not retain a recovery ref.']
          .filter(Boolean)
          .join(' ');
      }
    }
    return;
  }
  // The queue builds an integration again, unless an agent repaired it. An
  // unresolved merge goes back to an agent in the same worktree.
  const rebuilt = isIntegration(job) && !job.metadata.repairFrom;
  if (result.retryable || rebuilt) {
    return;
  }
  try {
    const merge = await context.probe(
      ['rev-parse', '--verify', 'MERGE_HEAD'],
      options
    );
    const snapshot = await retainWork(context, options, workspace.gitDir, {
      jobId: job.id,
      pending: merge?.trim(),
    });
    const ref = await recoveryRef(options, job.id, snapshot);
    if (ref !== null) {
      result.kept = recoveryName(job.id, snapshot);
    }
  } catch {
    // The worktree still holds the edits.
  }
};
