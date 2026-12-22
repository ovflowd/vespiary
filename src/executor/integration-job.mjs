/** @import {Job} from '#services/types.d.ts' */

/** @param {Job} job - Candidate for merge queue integration */
export function isIntegration(job) {
  return job.createdBy === 'merge-queue' && Boolean(job.metadata?.mergeHead);
}

/** Regenerated outputs and gate repairs start from a finished candidate, but
 * their single commit goes on the target below it.
 * @param {Pick<Job,'createdBy'|'metadata'>} job - Merge queue work
 * @returns {string|undefined} Parent of the resulting commit */
export function integrationBase({ createdBy, metadata }) {
  return createdBy === 'merge-queue'
    ? (metadata?.generateFrom ?? metadata?.repairFrom)
    : undefined;
}
