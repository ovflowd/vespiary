import { scrubText } from '#core/scrub.mjs';

/** @import {Job} from '#services/types.d.ts' */
/** @import {ReplayReport} from './conflict-hunks.mjs' */
/** @import {Failure, JobStatus, TrackedJob} from './types.d.ts' */

/**
 * @param {Job} job - Candidate for merge queue integration
 * @returns {boolean} True for merge-queue work carrying a reviewed head.
 */
export function isIntegration(job) {
  return job.createdBy === 'merge-queue' && Boolean(job.metadata?.mergeHead);
}

/** @param {Pick<Job,'createdBy'|'mode'|'metadata'>} job - Any job
 * @returns {boolean} Whether it only runs checks, without an agent */
export const isCheckRun = ({ createdBy, mode, metadata }) =>
  createdBy === 'merge-queue' && mode === 'ro' && Boolean(metadata?.checks);

/** Development builds of 0.3.0 queued such jobs. Nothing runs them any more.
 * @param {Pick<Job,'createdBy'|'mode'|'metadata'>} job - Any job
 * @returns {boolean} Whether it was to prove a check rule, which says nothing
 * about a change */
export const isProofRun = job =>
  isCheckRun(job) && Boolean(job.metadata.ruleProof);

/** @param {Pick<Job,'createdBy'|'mode'>} job - Any job
 * @returns {boolean} Whether it looks for the cause of a red CI step. It reads a
 * log that anybody may have written, so it answers and does nothing else */
export const isCauseJob = ({ createdBy, mode }) =>
  createdBy === 'ci-repair' && mode === 'ro';

/** The executor makes these commits alone, so no agent can ask for a signature.
 * @param {Pick<Job,'createdBy'|'metadata'>} job - Any job
 * @returns {boolean} Whether its commit may only land with the project's signature */
export const isSignedCandidate = ({ createdBy, metadata }) =>
  createdBy === 'merge-queue' &&
  metadata?.deterministic === true &&
  metadata.requireSignature === true &&
  Boolean(metadata.mergeHead);

/** Regenerated outputs and gate repairs start from a finished candidate, but
 * their single commit goes on the target below it.
 * @param {Pick<Job,'createdBy'|'metadata'>} job - Merge queue work
 * @returns {string|undefined} Parent of the resulting commit */
export function integrationBase({ createdBy, metadata }) {
  return createdBy === 'merge-queue'
    ? (metadata?.generateFrom ?? metadata?.repairFrom)
    : undefined;
}

/** @param {TrackedJob} item - Completed executor work
 * @param {Record<string, unknown>} metadata - Git outcome
 * @returns {string | undefined}
 * The integration status used by the merge queue to classify the result.
 */
export const integrationResult = (item, metadata) => {
  const { job } = item.state;
  if (job.createdBy === 'merge-queue' && job.metadata.deterministic === true) {
    if (metadata.gitError) {
      return String(metadata.gitError);
    }
    if (
      /** @type {ReplayReport|undefined} */ (metadata.replay)?.hunks.some(
        h => h.resolution === undefined
      )
    ) {
      return 'CONFLICT';
    }
    return metadata.committed
      ? 'INTEGRATED'
      : 'INTEGRATED\nEQUIVALENCE: COMPLETE';
  }
};

/** The failed regeneration command, which its job reports instead of a branch.
 * @param {TrackedJob} item - Active job
 * @param {JobStatus} status - Command results
 * @returns {Failure | undefined} Reason, if any command failed */
export const generatorFailure = (item, status) => {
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
    const problem = status.checkProblems?.[failed];
    return {
      error: `Regeneration failed: ${problem || `${command} (exit code ${code})`}`,
    };
  }
  if (!report.length || report.length !== checks.length) {
    return { error: 'Regeneration failed: missing command results' };
  }
};
