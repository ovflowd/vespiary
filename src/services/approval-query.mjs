import { inProjects, sqlList, textSearch } from '#store/sql.mjs';

/** @import { Approval, ServiceDeps, SqlCondition } from './types.d.ts' */

const approvalProject = `COALESCE(
  approvals.project_id,
  (SELECT j.project_id FROM jobs j WHERE j.id = approvals.job_id),
  (SELECT j.project_id FROM jobs j
    WHERE j.id = approvals.review_series_id OR j.review_series_id = approvals.review_series_id
    LIMIT 1),
  (SELECT s.project_id FROM legacy_review_series s WHERE s.series_id = approvals.review_series_id)
)`;

/** @param {readonly string[] | null | undefined} projectIds - Visible projects
 * @returns {SqlCondition} A clause on each approval's project. */
export const approvalInProjects = projectIds =>
  inProjects(approvalProject, projectIds);

/** The columns a search of approvals looks in. */
const SEARCH_COLUMNS = [
  'ref',
  'kind',
  'summary',
  'requested_by',
  "COALESCE(decided_by, '')",
];

/**
 * @typedef {object} ApprovalQuery
 * @property {Approval['state'] | 'decided'} [state] - One state, or
 * `decided` for any but pending
 * @property {string} [q] - Text to find in the ref, kind, summary or either
 * person
 * @property {readonly string[]} [kinds] - Kinds that match `q` too, such as
 * those whose name in the dashboard contains it
 * @property {string} [before] - The id of the last approval of the page
 * before
 * @property {string} [jobId] - One job
 * @property {number} [fromExpiry] - Deadline order from this timestamp
 * @property {number} [limit] - How many at most
 * @property {readonly string[] | null} [projectIds] - The projects a person
 * may read: an approval tied to no job is of no project
 */

/**
 * A condition keeping approvals whose columns contain `q`, or whose kind is
 * one of `kinds`.
 *
 * @param {string | undefined} q - The search text
 * @param {readonly string[] | undefined} kinds - Kinds that match it too
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
const approvalSearch = (q, kinds) => {
  const text = textSearch(SEARCH_COLUMNS, q);

  if (!text || !kinds?.length) {
    return text;
  }

  const [sql, ...params] = text;

  return [
    `(${sql} OR kind IN (${kinds.map(() => '?').join(', ')}))`,
    ...params,
    ...kinds,
  ];
};

/**
 * The conditions of a listing of approvals.
 *
 * @param {ApprovalQuery} query - The filters
 * @returns {SqlCondition[]} The conditions, for `whereClause`
 */
export const approvalConditions = query => [
  query.state === 'decided'
    ? ["state <> 'pending'"]
    : query.state && ['state = ?', query.state],
  approvalSearch(query.q, query.kinds),
  query.jobId && ['job_id = ?', query.jobId],
  query.fromExpiry === undefined
    ? query.before && ['id < ?', query.before]
    : [
        '(expires_at > ? OR (expires_at = ? AND id > ?))',
        query.fromExpiry,
        query.fromExpiry,
        query.before ?? '',
      ],
  approvalInProjects(query.projectIds),
];

/**
 * The projects approvals are about: the one Vespiary filed each for or its
 * job's.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {readonly Approval[]} approvals - The approvals
 * @returns {Promise<Map<string, { id: string, name: string }>>} By approval
 * id; one of no project has none
 */
export const projectsOf = async ({ store }, approvals) => {
  if (!approvals.length) {
    return new Map();
  }

  const ids = approvals.map(({ id }) => id);
  const rows = await store.all(
    `SELECT approvals.id AS approval, p.id, p.name
     FROM approvals JOIN projects p ON p.id = ${approvalProject}
     WHERE approvals.id IN ${sqlList(ids)}`,
    ids
  );

  return new Map(
    rows.map(row => [row.approval, { id: row.id, name: row.name }])
  );
};

/**
 * The project of one approval (`projectsOf`).
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @returns {Promise<{ id: string, name: string } | null>} The project, or null
 * for one of no project
 */
export const projectOf = async (deps, approval) => {
  const projects = await projectsOf(deps, [approval]);

  return projects.get(approval.id) ?? null;
};

/**
 * Only person principals are public. Other principals can be token ids or
 * arbitrary actor labels on older rows.
 * @param {unknown} principal - Requester or decision principal
 * @returns {string|null} Stable person id
 */
export const personId = principal =>
  typeof principal === 'string' && /^pe_[0-9a-hjkmnp-tv-z]{22}$/.test(principal)
    ? principal
    : null;
