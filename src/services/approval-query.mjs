import { jobInProjects, textSearch } from './utils.mjs';

/** @import { Approval, ServiceDeps, SqlCondition } from './types.d.ts' */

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
  jobInProjects('job_id', query.projectIds),
];

/**
 * The project an approval is about: its job's, or null for one tied to no
 * job.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Approval} approval - The approval
 * @returns {Promise<{ id: string, name: string } | null>} The project
 */
export const projectOf = async ({ store }, approval) => {
  if (!approval.jobId) {
    return null;
  }

  const row = await store.get(
    'SELECT p.id, p.name FROM jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?',
    [approval.jobId]
  );

  return row ? { id: row.id, name: row.name } : null;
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
