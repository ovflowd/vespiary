// Work that Vespiary started by itself, without anybody asking for it. The mark
// stays on all work that continues it, so the merge queue knows it when it
// lands.

import { forbidden } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { KEEPER } from '../review/followup-rules.mjs';

/** @import { Actor, QueueDeps } from '../types.d.ts' */

/** Creators that start such work. */
const ITSELF = new Set([KEEPER]);

/** @param {string} by - Who queued a job
 * @returns {boolean} Whether an orchestrator did */
export const byOrchestrator = by => /^(?:token:)?orchestrator(?::|$)/.test(by);

/** @param {{createdBy:string,metadata:Record<string,unknown>}} job - Stored job
 * @returns {boolean} Whether nobody asked for its work */
export const startedByItself = ({ createdBy, metadata }) =>
  ITSELF.has(createdBy) ||
  metadata.selfStarted === true ||
  // Nobody asked for a CI repair either, nor for what continues one.
  metadata.ciRepairWork === true;

/** @param {{parentId?:string|null,parent?:string,followUpOf?:string,metadata:Record<string,unknown>}} data - New job
 * @param {string} by - Who queues it
 * @returns {string[]} The jobs it comes from: whose agent asked for it, and
 * what it continues, repeats or fixes */
export const lineageSources = (data, by) =>
  [
    by.startsWith('job:') ? by.slice('job:'.length) : undefined,
    data.parentId,
    data.parent,
    data.followUpOf,
    data.metadata.rerunOf,
    data.metadata.fixOf,
  ].filter(id => typeof id === 'string');

/** @param {{repairedTests?:unknown}[]} holders - Metadata of jobs, or queue
 * entries
 * @returns {string[]} The tests they repair. A caller can have sent these. */
export const repairedTests = holders => [
  ...new Set(
    holders
      .flatMap(holder => holder.repairedTests)
      .filter(name => typeof name === 'string')
  ),
];

/** An agent does not run a repair of tests again: that would be one more job
 * than the four a month, also while reviews are paused. Vespiary tries again by
 * itself, and a person may.
 * @param {Parameters<typeof lineageSources>[0] & {kind?:string}} data - New job
 * @param {Actor} actor - Who queues it
 * @param {{id:string,metadata:Record<string,unknown>}[]} jobs - Where it comes from */
function assertRunAgain({ kind, metadata }, { by }, jobs) {
  const repair = jobs.some(
    job => job.id === metadata.rerunOf && job.metadata.testRepair
  );
  const agent = byOrchestrator(by) || by.startsWith('job:');
  if (repair && agent && kind !== 'review') {
    throw forbidden(
      'A repair of tests is not run again by an agent. Vespiary tries again by itself, or a person runs it again.'
    );
  }
}

/** Only Vespiary sets the mark: what a caller sends is dropped. A job of
 * another project counts too, as its agent may start work anywhere. The mark of
 * a repair of tests is passed on too, with the names of the tests. It only takes
 * rights away, so one that a caller sends may stay.
 * @param {QueueDeps} deps - Transaction
 * @param {Parameters<typeof assertRunAgain>[0]} data - New job
 * @param {Actor} actor - Who queues it */
export async function keepSelfStarted({ store }, data, actor) {
  const { metadata } = data;
  const { by } = actor;
  delete metadata.selfStarted;
  if (actor.selfStarted || ITSELF.has(by)) {
    metadata.selfStarted = true;
  }
  const sources = lineageSources(data, by);
  if (!sources.length) {
    return;
  }
  const rows = await store.all(
    `SELECT id, created_by, metadata FROM jobs WHERE id IN ${sqlList(sources)}`,
    sources
  );
  const jobs = rows.map(row => ({
    id: String(row.id),
    createdBy: String(row.created_by),
    metadata: fromJson(row.metadata, {}),
  }));
  if (jobs.some(startedByItself)) {
    metadata.selfStarted = true;
  }
  assertRunAgain(data, actor, jobs);
  const repairs = jobs.filter(job => job.metadata.testRepair);
  if (repairs.length) {
    metadata.testRepair = true;
    metadata.repairedTests = repairedTests([
      ...repairs.map(job => job.metadata),
      metadata,
    ]);
  }
}
