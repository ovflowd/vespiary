import { inProjects, whereClause } from './utils.mjs';
/** @import {ServiceDeps} from './types.d.ts' */

/**
 * Small rows for the bell, without prompts, results or provider metadata.
 * Completed work is ordered by finish time even for a long-running job.
 * @param {ServiceDeps} deps - Job store
 * @param {{projectIds:string[]|null,finished?:boolean,before?:string}} options - Scope and page
 * @returns Job notices
 */
export const jobNotices = async (
  { store },
  { projectIds, finished, before }
) => {
  const { where, params } = whereClause([
    inProjects('project_id', projectIds),
    finished ? ["state = 'succeeded'"] : ["state IN ('parked','failed')"],
    before && ['id < ?', before],
  ]);
  const order = finished ? 'finished_at DESC, id DESC' : 'id DESC';
  const reason =
    store.driver === 'postgres'
      ? "metadata ->> 'parkReason'"
      : "json_extract(metadata, '$.parkReason')";
  const rows = await store.all(
    `SELECT id,project_id,title,state,attempts,updated_at,finished_at, ${reason} AS reason,
    (SELECT parent.title FROM job_relations r JOIN jobs parent ON parent.id=r.related_id AND parent.project_id=jobs.project_id WHERE r.job_id=jobs.id AND r.relation='parent' LIMIT 1) AS origin FROM jobs ${where} ORDER BY ${order} LIMIT ?`,
    [...params, finished ? 50 : 1000]
  );
  return rows.map(row => ({
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    state: String(row.state),
    origin: row.origin,
    attempts: Number(row.attempts),
    held: row.state === 'parked' && row.reason === 'held',
    at: Number(row.finished_at ?? row.updated_at),
  }));
};

/**
 * Unanswered titles for a personal inbox, without fetching message bodies.
 * @param {ServiceDeps} deps - Store
 * @param {{personId?:string,before?:string}} options - Poster and cursor
 * @returns The pending requests
 */
export const requestNotices = async ({ store }, { personId, before }) => {
  const { where, params } = whereClause([
    ["waiting_on = 'human' AND kind NOT IN ('approval', 'info')"],
    personId && ['person_id = ?', personId],
    before && ['id < ?', before],
  ]);
  const rows = await store.all(
    `SELECT id,title,updated_at AS created_at,person_id,from_label FROM requests ${where} ORDER BY id DESC LIMIT 1000`,
    params
  );
  return rows.map(row => ({
    id: String(row.id),
    title: String(row.title),
    createdAt: Number(row.created_at),
    personId: row.person_id ? String(row.person_id) : undefined,
    personName: row.person_id ? String(row.from_label) : undefined,
  }));
};
