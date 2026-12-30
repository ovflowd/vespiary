import { requestedBranch } from '#git/branches/work-target.mjs';
import { digest } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, Project, QueueDeps } from '../types.d.ts' */

const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** @param {Row} row - A job
 * @returns {unknown} The review loop it is a round of, or itself */
const seriesOf = row => row.review_root ?? row.id;

/** @param {string} job - Job under the reviewed work
 * @returns {string} What the reviewer and whoever approves are told */
export const standsOnNote = job =>
  `This work stands on work that has not landed: job ${job}.`;

/**
 * What may stand in for a target the host lacks: the commit of the one job whose
 * branch it is, as the daemon recorded it. The rounds of a review loop on that
 * branch are one job: the newest counts, and it has to have succeeded. For a
 * branch that was pushed only the host answers.
 *
 * @param {QueueDeps} deps - The store
 * @param {Project} project - Project of the review
 * @param {Job} work - Reviewed job
 * @returns {Promise<{job:string,commit:string}|undefined>} Nothing if the target
 * is no branch, no job owns it, or more than one does
 */
export async function standInFor({ store }, project, work) {
  const branch = requestedBranch(work.baseRef ?? '');
  if (project.sourceKind !== 'git' || !branch || branch === work.branch) {
    return;
  }
  const rows = await store.all(
    `SELECT id, review_root, state, metadata FROM jobs WHERE project_id = ?
     AND branch = ? AND kind = 'agent' AND mode = 'rw' ORDER BY id DESC`,
    [project.id, branch]
  );
  // A project can change its repository and keep its jobs. A round that still
  // runs or crashed names none yet.
  const source = digest(project.source);
  const owners = rows
    .map(row => ({ row, metadata: fromJson(row.metadata, {}) }))
    .filter(({ metadata }) =>
      [undefined, source].includes(metadata.mergeSource)
    );
  const wrote = new Set(
    owners
      .filter(
        ({ row, metadata }) =>
          row.state === 'succeeded' && metadata.mergeSource === source
      )
      .map(({ row }) => seriesOf(row))
  );
  const newest = owners.find(({ row }) => wrote.has(seriesOf(row)));
  // An earlier round does not stand in for a newer one that did not succeed.
  if (
    wrote.size !== 1 ||
    newest?.row.state !== 'succeeded' ||
    newest.metadata.mergeSource !== source
  ) {
    return;
  }
  const { row, metadata } = newest;
  if (metadata.pushed !== true && commitId.test(metadata.commit)) {
    return { job: String(row.id), commit: metadata.commit };
  }
}
