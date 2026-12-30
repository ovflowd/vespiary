import { inProjects, whereClause } from '#store/sql.mjs';

import { CI_REPAIR } from './ci-repair-limits.mjs';
import { WRITTEN_BY_OTHERS, readableChats } from './request-query.mjs';
/** @import {ServiceDeps} from './types.d.ts' */

/** How a job is tied to the job it runs again. */
const AGAIN = "relation IN ('rerunOf', 'retryOf')";

/**
 * The first job of the reruns and retries each failed job of a page belongs
 * to, and how often it failed. Other jobs do not pay for the lookups. A review
 * series is no substitute: every sub-job shares the one of its parent.
 * @param {ServiceDeps['store']} store - Job store
 * @returns {string} SQL for the `series` and `failures` columns.
 */
const failureColumns = ({ driver }) => {
  const failed =
    "page.state = 'failed' OR (page.error IS NOT NULL AND page.error <> '')";
  const eventError =
    driver === 'postgres'
      ? "e.data ->> 'error'"
      : "json_extract(e.data, '$.error')";

  return `CASE WHEN ${failed} THEN (
      WITH RECURSIVE lineage(id) AS (
        SELECT page.id
        UNION
        SELECT r.related_id FROM lineage l CROSS JOIN job_relations r WHERE r.job_id=l.id AND r.${AGAIN}
      )
      SELECT l.id FROM lineage l
      ORDER BY EXISTS (SELECT 1 FROM job_relations r WHERE r.job_id=l.id AND r.${AGAIN}), l.id LIMIT 1
    ) END AS series,
    CASE WHEN ${failed} THEN (
      SELECT COUNT(*) FROM events e WHERE e.type IN ('job.failed', 'job.parked') AND e.subject_id=page.id
      AND (e.type = 'job.failed' OR ${eventError} IS NOT NULL)
    ) END AS failures,`;
};

/**
 * Leaves out a failure its work has gone past, so its notice closes by itself:
 * the review loop went on with another job or was approved, or a rerun, retry
 * or fix of the job runs or succeeded. A later failure has a notice of its own.
 * The concatenation keeps SQLite from walking the project's newer jobs by id.
 */
const NOT_MOVED_ON = `NOT EXISTS (
    SELECT 1 FROM jobs later WHERE later.review_root=jobs.review_root
      AND later.project_id=jobs.project_id AND later.id || '' > jobs.id AND later.state <> 'cancelled'
  ) AND NOT EXISTS (
    SELECT 1 FROM jobs root WHERE root.id=jobs.review_root AND root.review_status='approved'
  ) AND NOT EXISTS (
    WITH RECURSIVE again(id) AS (
      SELECT f.job_id FROM job_relations f WHERE f.related_id=jobs.id AND f.relation IN ('rerunOf', 'retryOf', 'fixOf')
      UNION
      SELECT r.job_id FROM again a CROSS JOIN job_relations r WHERE r.related_id=a.id AND r.${AGAIN}
    )
    SELECT 1 FROM again a CROSS JOIN jobs later
    WHERE later.id=a.id AND later.state NOT IN ('failed', 'parked', 'cancelled')
  )`;

/**
 * Small rows for the bell, without prompts or results.
 * Completed work is ordered by finish time even for a long-running job.
 * @param {ServiceDeps} deps - Job store
 * @param {{projectIds:string[]|null,finished?:boolean,before?:string}} options - Scope and page
 * @returns {Promise<{ id: string, projectId: string, title: string, state:
 * string, origin: any, error: string, gateFailureSummary: any, series: string,
 * failures: number, attempts: number, retries: number, held: boolean, at:
 * number }[]>} One notice per job of the page.
 */
export const jobNotices = async (
  { store },
  { projectIds, finished, before }
) => {
  const { where, params } = whereClause([
    inProjects('project_id', projectIds),
    finished ? ["state = 'succeeded'"] : ["state IN ('parked','failed')"],
    finished ? null : [NOT_MOVED_ON],
    // What becomes of a red step is told with the step, in one message.
    finished
      ? ["(created_by <> ? OR mode = 'rw')", CI_REPAIR]
      : ['created_by <> ?', CI_REPAIR],
    before && ['id < ?', before],
  ]);
  const order = finished ? 'finished_at DESC, id DESC' : 'id DESC';
  // Picks the page before it looks anything up for its jobs. A cross join
  // keeps the order of the tables: SQLite would rather walk every job of the
  // project, or every relation of a kind, to find one row.
  const rows = await store.all(
    `SELECT id,project_id,title,state,attempts,updated_at,finished_at,error, metadata ->> 'gateFailureSummary' AS gate_summary, metadata ->> 'parkReason' AS reason, metadata ->> 'retries' AS retries,
    ${finished ? '' : failureColumns(store)}
    (SELECT parent.title FROM job_relations r CROSS JOIN jobs parent
      WHERE r.job_id=page.id AND r.relation='parent' AND parent.id=r.related_id AND parent.project_id=page.project_id LIMIT 1) AS origin
    FROM jobs page WHERE id IN (SELECT id FROM jobs ${where} ORDER BY ${order} LIMIT ?) ORDER BY ${order}`,
    [...params, finished ? 50 : 1000]
  );
  return rows.map(row => ({
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    state: String(row.state),
    origin: row.origin,
    error: typeof row.error === 'string' ? row.error.trim() : '',
    gateFailureSummary: row.gate_summary,
    series: String(row.series ?? row.id),
    failures: Math.max(1, Number(row.failures)),
    attempts: Number(row.attempts),
    retries: Number(row.retries),
    held: row.state === 'parked' && row.reason === 'held',
    at: Number(row.finished_at ?? row.updated_at),
  }));
};

/**
 * Unanswered titles for a personal inbox, without fetching message bodies.
 * What the viewer wrote is owed to them, never by them. A person's message the
 * orchestrator is late with needs another human although it still owes it.
 * @param {ServiceDeps} deps - Store
 * @param {{personId?:string,viewerId?:string,dmReader?:string|null,before?:string}} options - Poster, reader, whose private chats and cursor
 * @returns {Promise<{ id: string; title: string; createdAt: number; revision: number; late: boolean; dm: boolean; personId: string | undefined; personName: string | undefined; }[]>} The pending requests
 */
export const requestNotices = async (
  { store },
  { personId, viewerId, dmReader, before }
) => {
  const { where, params } = whereClause([
    [
      "(waiting_on = 'human' OR (waiting_on = 'agent' AND stale_at IS NOT NULL)) AND kind NOT IN ('approval', 'info')",
    ],
    personId && ['person_id = ?', personId],
    viewerId && [WRITTEN_BY_OTHERS, viewerId],
    dmReader !== undefined && readableChats(dmReader),
    before && ['id < ?', before],
  ]);
  const rows = await store.all(
    `SELECT id,title,updated_at AS created_at,person_id,from_label,revision,waiting_on,chat_kind FROM requests ${where} ORDER BY id DESC LIMIT 1000`,
    params
  );
  return rows.map(row => ({
    id: String(row.id),
    title: String(row.title),
    createdAt: Number(row.created_at),
    revision: Number(row.revision),
    late: row.waiting_on === 'agent',
    dm: row.chat_kind === 'dm',
    personId: row.person_id ? String(row.person_id) : undefined,
    personName: row.person_id ? String(row.from_label) : undefined,
  }));
};
