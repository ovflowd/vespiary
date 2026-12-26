export const id = '054_durable_review_series';

/**
 * Resolve legacy links before deleting the copied grants. An enqueue event
 * can establish the project of a deleted job. Its own ancestry may be gone,
 * so keep track of the gap for decisions on earlier work in that project.
 * The links get a table with an index, because SQLite reads a common table
 * expression in full again for each job of the recursive step.
 * @param {string} rerunOf - Source in legacy job metadata
 * @param {string} eventProject - Project in a retained enqueue event
 * @returns {string}
 * The SQL that resolves durable series IDs from surviving lineage.
 */
const lineage = (rerunOf, eventProject) => `
CREATE TEMP TABLE legacy_review_links AS
WITH candidates AS (
  SELECT j.id, j.project_id, j.kind,
    j.review_series_id, j.parent_id,
    CASE WHEN ${rerunOf} < j.id AND j.kind = 'review' THEN ${rerunOf} END AS rerun_of
  FROM jobs j
), targets AS (
  SELECT c.*, COALESCE(c.review_series_id, c.parent_id, c.rerun_of) AS target
  FROM candidates c
), checked AS (
  SELECT t.*,
    p.id AS existing_parent,
    p.project_id AS parent_project,
    p.kind AS parent_kind,
    (SELECT ${eventProject} FROM events e
     WHERE e.subject_kind = 'job' AND e.subject_id = t.target AND e.type = 'job.queued'
     ORDER BY e.id LIMIT 1) AS event_project
  FROM targets t LEFT JOIN jobs p ON p.id = t.target
)
SELECT id, project_id,
  CASE WHEN parent_project = project_id AND
    (review_series_id IS NOT NULL OR parent_id IS NOT NULL OR parent_kind = kind)
    THEN existing_parent END AS parent,
  CASE WHEN existing_parent IS NOT NULL THEN id
    WHEN review_series_id IS NOT NULL OR event_project = project_id THEN target
    ELSE id END AS root,
  CASE WHEN existing_parent IS NULL AND (event_project IS NULL OR event_project = project_id)
    THEN target END AS missing
FROM checked;
CREATE INDEX legacy_review_links_parent ON legacy_review_links (parent);

CREATE TEMP TABLE legacy_review_lineage AS
WITH RECURSIVE series (id, project_id, root, missing) AS (
  SELECT id, project_id, root, missing FROM legacy_review_links WHERE parent IS NULL
  UNION ALL
  SELECT child.id, s.project_id, s.root, s.missing
  FROM series s JOIN legacy_review_links child ON child.parent = s.id
)
SELECT * FROM series;

UPDATE jobs SET review_series_id = NULLIF(s.root, jobs.id)
FROM legacy_review_lineage s WHERE s.id = jobs.id;

`;

// Keep the project for earlier series even if their last job is deleted
// while a Stop is pending.
const keepGaps = `
CREATE TABLE legacy_review_series (
  series_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  missing_id TEXT
);
CREATE INDEX legacy_review_series_gaps ON legacy_review_series (project_id, missing_id);
WITH gaps AS (
  SELECT project_id, MAX(missing) AS newest_gap FROM legacy_review_lineage
  WHERE missing IS NOT NULL GROUP BY project_id
)
INSERT INTO legacy_review_series
SELECT DISTINCT s.root, s.project_id, s.missing
FROM legacy_review_lineage s JOIN gaps g ON g.project_id = s.project_id
WHERE s.missing IS NOT NULL OR s.root < g.newest_gap;
DROP TABLE legacy_review_lineage;
DROP TABLE legacy_review_links;

`;

/**
 * Bind review options so that their job can be deleted before a decision.
 * @param {string} options - Table of review options and their action types
 * @returns {string} The SQL that adds and fills the durable approval binding.
 */
const bindApprovals = options => `
ALTER TABLE approvals ADD COLUMN review_series_id TEXT;
CREATE TEMP TABLE legacy_review_options AS ${options};
UPDATE approvals AS a SET review_series_id = COALESCE(
  (SELECT COALESCE(j.review_series_id, j.id) FROM jobs j WHERE j.id = a.job_id),
  a.job_id
)
WHERE a.id IN (SELECT approval_id FROM legacy_review_options)
  AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = a.job_id OR j.review_series_id = a.job_id);

`;

/**
 * Preserve copied grants once and recover distinct retained approvals. Use
 * the latest recorded action to distinguish an extension from an
 * older stop on a sibling. A newer stop timestamp survives event retention.
 * @param {string} choice - Selected label in a decided approval
 * @returns {string}
 * The SQL that reconciles grants with retained approval actions.
 */
const mergeGrants = choice => `
CREATE TABLE durable_review_extensions (
  job_id TEXT PRIMARY KEY,
  rounds INTEGER NOT NULL,
  cancelled_at BIGINT
);
WITH grants AS (
  SELECT COALESCE(j.review_series_id, j.id) AS series, MAX(g.rounds) AS rounds,
    MAX(g.cancelled_at) AS stopped_at
  FROM review_extensions g JOIN jobs j ON j.id = g.job_id
  GROUP BY COALESCE(j.review_series_id, j.id)
), actions AS (
  SELECT a.id AS approval_id, a.review_series_id AS series, o.action, a.decided_at,
    ROW_NUMBER() OVER (PARTITION BY a.review_series_id ORDER BY a.decided_at DESC,
      COALESCE((SELECT MAX(e.id) FROM events e WHERE e.subject_kind = 'approval'
        AND e.subject_id = a.id AND e.type = 'approval.decided'), 0) DESC,
      COALESCE((SELECT MAX(d.publication) FROM audit d WHERE d.action = 'decision.answer'
        AND d.target = a.ref AND d.at = a.decided_at), 0) DESC, a.id DESC) AS position
  FROM approvals a JOIN legacy_review_options o ON o.approval_id = a.id
  WHERE a.state = 'approved' AND a.decided_at IS NOT NULL AND a.review_series_id IS NOT NULL
    AND o.label = ${choice}
)
INSERT INTO durable_review_extensions (job_id, rounds, cancelled_at)
SELECT series.id,
  CASE WHEN retained.rounds > g.rounds THEN retained.rounds ELSE COALESCE(g.rounds, retained.rounds, 0) END,
  CASE WHEN a.action = 'extend_review_cap' AND (g.stopped_at IS NULL OR g.stopped_at <= a.decided_at)
    THEN NULL
    WHEN a.action = 'cancel_review' AND (g.stopped_at IS NULL OR g.stopped_at < a.decided_at)
    THEN a.decided_at
    ELSE g.stopped_at END
FROM (SELECT series AS id FROM grants UNION SELECT series FROM actions) series
LEFT JOIN grants g ON g.series = series.id
LEFT JOIN actions a ON a.series = series.id AND a.position = 1
LEFT JOIN (
  SELECT series, COUNT(DISTINCT approval_id) AS rounds FROM actions WHERE action = 'extend_review_cap' GROUP BY series
) retained ON retained.series = series.id;
DROP TABLE review_extensions;
ALTER TABLE durable_review_extensions RENAME TO review_extensions;
DROP TABLE legacy_review_options;
`;

/**
 * Builds the migration with the dialect's JSON expressions.
 * @param {string} rerunOf - Source in legacy metadata
 * @param {string} eventProject - Project in a retained enqueue event
 * @param {string} options - Table of review options and their action types
 * @param {string} choice - Selected label in a decided approval
 * @returns {string} The ordered SQL for the complete durable-series migration.
 */
const durable = (rerunOf, eventProject, options, choice) =>
  lineage(rerunOf, eventProject) +
  keepGaps +
  bindApprovals(options) +
  mergeGrants(choice);

/** Approved extensions that already have a durable series binding.
 * @param {string} options - Saved option labels and action types
 * @param {string} choice - Selected label
 * @returns {string}
 * The query that extracts approved extensions already bound to a series.
 */
const retainedExtensions = (options, choice) => `
WITH options AS (${options}), retained AS (
  SELECT a.review_series_id AS series, COUNT(DISTINCT a.id) AS rounds
  FROM approvals a JOIN options o ON o.approval_id = a.id
  WHERE a.state = 'approved' AND a.review_series_id IS NOT NULL
    AND o.label = ${choice} AND o.action = 'extend_review_cap'
  GROUP BY a.review_series_id
)
INSERT INTO review_extensions (job_id, rounds)
SELECT series, rounds FROM retained WHERE TRUE
ON CONFLICT (job_id) DO UPDATE SET rounds = excluded.rounds
WHERE review_extensions.rounds < excluded.rounds;
`;

const sqliteOptions = `SELECT a.id AS approval_id, json_extract(o.value, '$.label') AS label,
    json_extract(o.value, '$.action.type') AS action
  FROM approvals a JOIN json_each(CASE WHEN json_valid(a.detail) THEN a.detail END, '$.options') o
  WHERE a.kind = 'orchestrator.decision' AND CASE WHEN o.type = 'object' THEN
    json_extract(a.detail, '$.work_ref') = a.job_id
    AND json_extract(o.value, '$.action.workItem') = a.job_id
    AND json_extract(o.value, '$.action.type') IN ('cancel_review', 'extend_review_cap')
  END`;
const sqliteChoice =
  "CASE WHEN json_valid(a.detail) THEN json_extract(a.detail, '$.choice') END";

const postgresOptions = `SELECT a.id AS approval_id, o->>'label' AS label, o->'action'->>'type' AS action
  FROM approvals a CROSS JOIN LATERAL
    jsonb_array_elements(CASE WHEN jsonb_typeof(a.detail->'options') = 'array'
      THEN a.detail->'options' ELSE '[]'::jsonb END) o
  WHERE a.kind = 'orchestrator.decision' AND a.detail->>'work_ref' = a.job_id
    AND o->'action'->>'workItem' = a.job_id
    AND o->'action'->>'type' IN ('cancel_review', 'extend_review_cap')`;
const postgresChoice = "a.detail->>'choice'";

export const sqlite = durable(
  "CASE WHEN json_valid(j.metadata) THEN json_extract(j.metadata, '$.rerunOf') END",
  "CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.projectId') END",
  sqliteOptions,
  sqliteChoice
);
export const postgres = durable(
  "j.metadata->>'rerunOf'",
  "e.data->>'projectId'",
  postgresOptions,
  postgresChoice
);
export const repairSqlite = retainedExtensions(sqliteOptions, sqliteChoice);
export const repairPostgres = retainedExtensions(
  postgresOptions,
  postgresChoice
);
