/** @import {Job} from '#services/types.d.ts' */

/**
 * @param {Job} job - Candidate for merge queue integration
 * @returns {boolean} True for merge-queue work carrying a reviewed head.
 */
export function isIntegration(job) {
  return job.createdBy === 'merge-queue' && Boolean(job.metadata?.mergeHead);
}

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
