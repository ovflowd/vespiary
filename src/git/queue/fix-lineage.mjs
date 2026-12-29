import { distinct, execution, releases } from './model-identity.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { Entry } from './types.d.ts' */

/** @param {Job} job - Agent or review
 * @returns {string|undefined} The release that its usage names, if it is one
 * that the job selected */
function author({ provider, model, metadata }) {
  const selected = model ? `${provider}:${model}` : provider;
  const reported = metadata.reportedModel;
  return typeof reported === 'string'
    ? execution(selected, reported)
    : undefined;
}

/** A job that ran again, or continues an earlier try, may carry text of a model
 * that its usage no longer names.
 * @param {Job} job - Writer
 * @returns {(string|undefined)[]} Releases that wrote, undefined where unknown */
function writers(job) {
  const { mergeRuns, rerunOf, retryOf, reportedModels } = job.metadata;
  if (mergeRuns !== 1 || rerunOf || retryOf || !Array.isArray(reportedModels)) {
    return [undefined];
  }
  return [author(job), ...releases(job.provider, reportedModels)];
}

/** A queue fix resolves conflicts that nobody reviewed, so a standing grant
 * takes it only if usage shows that another model reviewed every writer.
 * @param {(id: string) => Promise<Job>} get - Job lookup
 * @param {Job} job - Reviewed work
 * @param {Job} review - Its approval
 * @returns {Promise<Entry['mergeFix']>} Nothing for work outside a queue fix */
export async function fixLineage(get, job, review) {
  if (!job.metadata.mergeFix) {
    return;
  }
  const reviewer = author(review);
  let work = job;
  const seen = new Set();
  while (work.metadata.mergeFix && !seen.has(work.id)) {
    seen.add(work.id);
    const independent = writers(work).every(
      writer => writer && reviewer && distinct(reviewer, writer)
    );
    if (!independent) {
      return 'unconfirmed';
    }
    if (!work.parentId) {
      break;
    }
    try {
      work = await get(work.parentId);
    } catch {
      return 'unconfirmed';
    }
  }
  return 'independent';
}
