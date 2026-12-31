import { enrollmentOptions } from './edit-entry.mjs';
import { restored } from './repair-origin.mjs';
import { sourceBranch } from './state.mjs';
/** @import { z } from 'zod' */
/** @import { controls } from './control.mjs' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Entry } from './types.d.ts' */

/** @param {Entry[]} entries - Queue
 * @param {Job} job - Reviewed work
 * @param {Job} review - Latest verdict
 * @param {z.infer<typeof controls> & {requester:string,people:string[],mergeFix?:Entry['mergeFix'],ciRepairWork?:Entry['ciRepairWork'],selfStarted?:Entry['selfStarted'],issueTask?:Entry['issueTask']}} input - Ordering, and everyone who had a part in the work */
export function addReviewed(entries, job, review, input) {
  const { id } = job;
  const { previous, depends } = enrollmentOptions(
    entries,
    id,
    review.id,
    input.depends
  );
  const reviewedAt = Number(review.finishedAt);
  const inherited = restored(entries, job, reviewedAt);
  if (previous) {
    entries.splice(entries.indexOf(previous), 1);
  }
  // Whoever asks an agent to fix failed work did not write that work.
  const failed = entries.find(e => e.fix === id);
  entries.push({
    id,
    author: failed?.author ?? job.createdBy,
    sourceBranch: sourceBranch(job),
    requester: input.requester,
    people: input.people,
    reviewedAt,
    review: review.id,
    head: job.metadata.commit,
    depends,
    priority: input.priority ?? previous?.priority ?? 0,
    state: 'waiting',
    mergeFix: input.mergeFix,
    ciRepairWork: input.ciRepairWork,
    selfStarted: input.selfStarted,
    issueTask: input.issueTask,
    ...inherited,
  });
}

/** @param {Entry[]} entries - Queue
 * @param {string} id - Reviewed job */
export function forgetRemoval(entries, id) {
  const index = entries.findIndex(e => e.id === id && e.state === 'removed');
  if (index >= 0) {
    entries.splice(index, 1);
  }
}
