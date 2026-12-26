import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

/** @import {Lane} from '#git/queue/merge.mjs' */
/** @import {ServiceDeps} from './types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @typedef {{id:string,project:string,title:string,reason:string,at:number}} Refusal */

/** Why the merge queue did not take an approval, by the id of its review. */
export const REFUSED = 'merge.refused';

/** @param {Row} job - Any round
 * @returns {string} The branch of the first round, or the only job without one */
const rootOf = ({ id, branch }) => branch?.replace(/-r\d+$/, '') ?? id;

/** @param {Row} job - Any round
 * @returns {string} What all rounds of one piece of work share */
const workOf = job => `${job.project_id} ${rootOf(job)}`;

/** Approved work the queues did not take. Notes are never taken back, so reading
 * decides whether one still applies: its approval is the last verdict on the
 * work and its later rounds, and no queue has had it.
 * @param {ServiceDeps} deps - Job store
 * @param {Pick<Lane,'entries'>[]} lanes - Every queue
 * @returns {Promise<Refusal[]>} One per piece of work, newest first */
export async function refusals({ store }, lanes) {
  const rows = await store.all(
    `SELECT k.key AS review, k.value, k.updated_at, w.id, w.project_id, w.branch, w.title, w.metadata
     FROM kv k JOIN jobs v ON v.id = k.key JOIN jobs w ON w.id = v.parent_id
     WHERE k.namespace = ? ORDER BY k.updated_at DESC, k.key DESC`,
    [REFUSED]
  );
  const entries = lanes.flatMap(lane => lane.entries);
  const seen = new Set([
    ...entries.map(e => e.review),
    ...entries
      .filter(e => !['removed', 'retired', 'superseded'].includes(e.state))
      .map(e => e.id),
  ]);
  const open = rows.filter(
    row =>
      !seen.has(row.review) &&
      !seen.has(row.id) &&
      fromJson(row.metadata, {}).pullRequest?.state !== 'merged'
  );
  if (!open.length) {
    return [];
  }
  const last = await lastVerdicts(store, open);
  return open
    .filter(row => last.get(workOf(row)) === row.review)
    .map(row => ({
      id: row.id,
      project: row.project_id,
      title: row.title,
      reason: JSON.parse(row.value),
      at: Number(row.updated_at),
    }));
}

/** @param {ServiceDeps['store']} store - Job store
 * @param {Row[]} jobs - Any rounds
 * @returns {Promise<Map<string,string>>} The deciding review of each piece of work: the last finished one of its newest reviewed round */
async function lastVerdicts(store, jobs) {
  const works = new Set(jobs.map(workOf));
  const projects = [...new Set(jobs.map(job => job.project_id))];
  const roots = [...new Set(jobs.map(rootOf))];
  const [oldest] = jobs.map(job => job.id).toSorted();
  const later = await store.all(
    `SELECT id, project_id, branch FROM jobs WHERE project_id IN ${sqlList(projects)} AND id >= ?
       AND (branch LIKE '%-r%' OR branch IN ${sqlList(roots)})`,
    [...projects, oldest, ...roots]
  );
  const rounds = new Map(
    [...jobs, ...later]
      .filter(job => works.has(workOf(job)))
      .map(job => [job.id, job])
  );
  const reviews = await store.all(
    `SELECT id, parent_id, project_id FROM jobs WHERE parent_id IN ${sqlList([...rounds.keys()])}
       AND kind = 'review' AND state = 'succeeded' AND created_by <> 'review-triage'
     ORDER BY parent_id DESC, review_attempt DESC, finished_at DESC, id DESC`,
    [...rounds.keys()]
  );
  const last = new Map();
  for (const { id, parent_id: parent, project_id: project } of reviews) {
    const job = rounds.get(parent);
    if (job && job.project_id === project && !last.has(workOf(job))) {
      last.set(workOf(job), id);
    }
  }
  return last;
}
