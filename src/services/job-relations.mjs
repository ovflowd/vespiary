import { scrubText } from '#core/scrub.mjs';
import { fromJson, num } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { cancellationTime } from './job-model.mjs';
/** @import { Job, ServiceDeps, SqlCondition } from './types.d.ts' */
/** @import {JobLink} from './models.d.ts' */
/** @import {Row} from '#store/types.d.ts' */

const columns = `r.*,j.id,j.title,j.kind,j.provider,j.model,j.state,j.priority,j.created_by AS creator,j.created_at AS born,j.started_at,j.finished_at,j.branch,j.base_ref,j.stack_detached,j.metadata,j.result_summary,j.review_root,root.title AS original,review_target.id AS review_target`;
const roots = `LEFT JOIN jobs root ON root.id=j.review_root AND root.project_id=j.project_id
LEFT JOIN jobs review_target ON j.kind='review' AND review_target.id=COALESCE(j.review_root,j.parent_id) AND review_target.project_id=j.project_id`;

/** @param {Row} row - Linked job and edge
 * @returns {JobLink} Display fields only. */
function link(row) {
  const { verdict, reviewRound, findingKey, cancelled } = fromJson(
    row.metadata,
    {}
  );
  const cancelledAt = cancellationTime(row, cancelled);
  const title =
    row.original ||
    row.title.replace(/^(?:(?:(?:Fix|Review) )+round \d+:\s*)+/u, '') ||
    row.title;
  return {
    detached: Boolean(row.stack_detached),
    baseRef: row.base_ref,
    at: Number(row.created_at ?? row.born),
    id: row.id,
    title,
    ...(title !== row.title && { originalTitle: row.title }),
    kind: row.kind,
    ...(row.review_target && { reviewTarget: row.review_target }),
    provider: row.provider,
    model: row.model,
    state: row.state,
    priority: Number(row.priority),
    createdBy: row.creator,
    createdAt: Number(row.born),
    startedAt: num(row.started_at),
    finishedAt: num(row.finished_at),
    ...(cancelledAt !== undefined && { cancelledAt }),
    branch: row.branch,
    type: row.relation,
    reason: row.reason,
    actor: row.created_by,
    relatedId: row.related_id,
    jobId: row.job_id,
    ...(row.relation === 'followUpOf' &&
      typeof findingKey === 'string' && { findingKey }),
    ...(typeof verdict === 'string' && { verdict }),
    ...(Number.isSafeInteger(reviewRound) &&
      reviewRound > 0 && { round: reviewRound }),
  };
}

/** Batch both directions. Only same-project targets are visible.
 * @param {Pick<ServiceDeps,'store'>} deps - Database
 * @param {Job[]} jobs - Page to annotate
 * @param {boolean} detail - Include sub-job results
 * @returns {Promise<Job[]>} The same jobs with their relations filled in.
 */
export async function annotate({ store }, jobs, detail = false) {
  if (!jobs.length) {
    return jobs;
  }
  const ids = jobs.map(j => j.id);
  const rows = await store.all(
    `SELECT ${columns},s.id AS owner FROM jobs s JOIN job_relations r ON (s.id=r.job_id OR s.id=r.related_id)
JOIN jobs j ON j.id=CASE WHEN s.id=r.job_id THEN r.related_id ELSE r.job_id END AND j.project_id=s.project_id
${roots} WHERE s.id IN ${sqlList(ids)} ORDER BY r.created_at,r.job_id`,
    ids
  );
  if (detail && jobs[0]?.autopilot?.root === jobs[0]?.id && jobs[0]) {
    await includeRounds(store, jobs[0], rows);
  }
  const groups = Map.groupBy(rows, r => r.owner);
  for (const job of jobs) {
    const links = (groups.get(job.id) ?? []).map(row => ({
      ...link(row),
      ...(detail &&
        row.related_id === job.id &&
        row.relation === 'parent' &&
        row.result_summary && {
          resultSummary: scrubText(row.result_summary, 1000),
        }),
    }));
    summarize(job, links);
  }
  return jobs;
}

/** Traverse both ways with UNION so even corrupt historic cycles terminate.
 * @param {ServiceDeps} deps - Database
 * @param {Job} job - Authorized job
 * @returns {Promise<JobLink[]>} Every job connected to this one, itself
 * included.
 */
export async function tree({ store }, job) {
  const rows = await store.all(
    `WITH RECURSIVE members(id) AS (
 SELECT id FROM jobs WHERE id=?
 UNION SELECT j.id FROM members m JOIN job_relations r ON (m.id=r.related_id OR m.id=r.job_id)
 JOIN jobs j ON j.id=CASE WHEN m.id=r.job_id THEN r.related_id ELSE r.job_id END
 WHERE j.project_id=? AND NOT EXISTS (SELECT 1 FROM jobs hidden WHERE hidden.id=r.job_id AND hidden.stack_detached=1) AND r.relation NOT IN ('dependsOn','references')
) SELECT ${columns} FROM members m JOIN jobs j ON j.id=m.id
LEFT JOIN job_relations r ON j.stack_detached=0 AND r.job_id=j.id AND r.relation NOT IN ('dependsOn','references') AND r.related_id IN (SELECT id FROM members)
${roots} ORDER BY j.created_at,j.id,r.relation`,
    [job.id, job.projectId]
  );
  return [...new Map(rows.map(row => [row.id, link(row)])).values()];
}

/** @param {Job} job - Annotated job
 * @param {JobLink[]} links - Both directions */
function summarize(job, links) {
  const direct = new Set(
    links.filter(r => r.type !== 'references').map(r => r.id)
  );
  const visible = links.filter(
    r => r.type !== 'references' || !direct.has(r.id)
  );
  const relations = visible.filter(r => r.jobId === job.id);
  const relatedJobs = visible.filter(
    r => r.jobId !== job.id && r.type !== 'dependsOn'
  );
  const children = relatedJobs.filter(r => r.type === 'parent');
  const followUps = relatedJobs.filter(r => r.type === 'followUpOf');
  const done = children.filter(r =>
    ['failed', 'cancelled', 'succeeded'].includes(r.state)
  ).length;
  Object.assign(job, {
    relations,
    relatedJobs,
    children,
    followUps,
    waitingForSubJobs: done < children.length,
    aggregate: {
      total: children.length,
      done,
      succeeded: children.filter(r => r.state === 'succeeded').length,
      failed: children.filter(r => r.state === 'failed').length,
    },
  });
  const source = relations.find(r => ['fixOf', 'reviewOf'].includes(r.type));
  if (source && /^(?:(?:fix|review) )+round \d+:|^review: /i.test(job.title)) {
    job.title = source.title;
  }
}

/** @param {ServiceDeps} deps - Transaction
 * @param {Job} job - Stack member
 * @param {boolean} detached - Start a separate stack at this job
 * @param {string} by - Administrator
 * @returns {Promise<{ id: string, detached: boolean }>} The new stack setting.
 */
export async function setStack({ store, tx }, job, detached, by) {
  await tx.run(async () => {
    await store.run('UPDATE jobs SET stack_detached=? WHERE id=?', [
      Number(detached),
      job.id,
    ]);
    await tx.append(
      'job.updated',
      { kind: 'job', id: job.id },
      { jobIds: [job.id], projectIds: [job.projectId], by, detached }
    );
  });
  return { id: job.id, detached };
}

/** @param {string} [type] - Outgoing relation
 * @returns {SqlCondition} Scope-safe relation filter */
export function relationFilter(type) {
  return (
    type && [
      'EXISTS (SELECT 1 FROM job_relations r JOIN jobs target ON target.id=r.related_id AND target.project_id=jobs.project_id WHERE r.job_id=jobs.id AND r.relation=?)',
      type,
    ]
  );
}

/** Include review descendants whose immediate source is an earlier fix.
 * @param {ServiceDeps['store']} store - Database
 * @param {Job} job - Review root
 * @param {Row[]} rows - Direct links */
async function includeRounds(store, job, rows) {
  // SQLite prefers a relation filter over the review root and then walks the
  // relations of every review, so select those rounds here instead.
  const rounds = await store.all(
    `SELECT ${columns} FROM jobs j JOIN job_relations r ON j.id=r.job_id
${roots} WHERE j.review_root=? AND j.project_id=? AND r.related_id<>?
AND EXISTS (SELECT 1 FROM jobs work WHERE work.id=r.related_id AND work.project_id=j.project_id) ORDER BY r.created_at,r.job_id`,
    [job.id, job.projectId, job.id]
  );
  for (const row of rounds) {
    if (['reviewOf', 'fixOf'].includes(row.relation)) {
      rows.push({ ...row, owner: job.id });
    }
  }
}
