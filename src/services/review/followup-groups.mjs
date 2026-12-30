import { findingJson, severities } from './followup-rules.mjs';

/** @import { Audience } from './followup-rules.mjs' */
/** @import {Store, SqlValue} from '#store/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @typedef {{for?:Audience,limit:number,groupId?:string,offset?:number,status?:string,search?:string,category?:string,project?:string,severity?:string,grouped?:string}} GroupQuery */

/**
 * Extract only fields needed before pagination.
 * @param {Store} store - Registry database
 * @param {boolean} search - Include evidence in the search
 * @param {string} where - Visibility predicate
 * @returns {string} The `SELECT` over the visible records
 */
function projection(store, search, where) {
  const json = findingJson(store);
  const site = `(${json}->'location')`;
  return `SELECT f.id, f.project_id, f.source_digest, f.private_context,
    p.name AS project, ${json}->>'class' AS category, ${json}->>'severity' AS severity,
    ${site}->>'file' AS file_name, ${site}->>'symbol' AS symbol_name,
    CAST(${site}->>'line' AS TEXT) AS line_no,
    ${
      search
        ? `j.title AS title, ${json}->>'suggestion' AS suggestion,
    ${json}->>'reproduction' AS reproduction,`
        : ''
    }
    CASE ${json}->>'severity' ${severities.map((name, i) => `WHEN '${name}' THEN ${i}`).join(' ')}
      ELSE ${severities.length} END AS urgency,
    CASE WHEN f.dismissed_at IS NOT NULL THEN 'Dismissed'
      WHEN f.issue_url IS NOT NULL THEN 'Exported'
      WHEN f.job_id IS NOT NULL THEN 'Job queued' ELSE 'Open' END AS disposition
    FROM review_followups f JOIN projects p ON p.id=f.project_id
    ${search ? 'LEFT JOIN jobs j ON j.id=f.work_id AND j.project_id=f.project_id' : ''}
    ${where}`;
}

/**
 * Keep facet counts independent of the selected disposition.
 * @param {GroupQuery} options - Active filters
 * @param {SqlValue[]} params - Bound parameters
 * @returns {string} The `WHERE` condition of the filters
 */
function predicate(options, params) {
  const conditions = [];
  for (const field of /** @type {const} */ ([
    'category',
    'project',
    'severity',
  ])) {
    if (options[field]) {
      conditions.push(`${field}=?`);
      params.push(options[field]);
    }
  }
  const term = options.search?.trim();
  if (term) {
    conditions.push(`LOWER(concat_ws(' ', project, title, category, suggestion,
      reproduction, symbol_name, file_name || ':' || line_no)) LIKE LOWER(?) ESCAPE '!'`);
    params.push(`%${term.replaceAll(/[!%_]/g, '!$&')}%`);
  }
  return conditions.join(' AND ') || '1=1';
}

// A review fingerprint follows a symbol across line shifts. Older records
// without symbols only have an exact line to identify the site.
const groups = `ranked AS (
  SELECT id, project_id, source_digest, private_context, disposition, matches, urgency,
    file_name || ':' || line_no AS site,
    COUNT(*) OVER (PARTITION BY project_id, category) AS recurrence,
    MIN(id) OVER (PARTITION BY project_id, source_digest, private_context,
      disposition, category, file_name, NULLIF(symbol_name,''),
      CASE WHEN NULLIF(symbol_name,'') IS NULL THEN line_no END,
      CASE WHEN file_name IS NULL OR category IS NULL OR
        (NULLIF(symbol_name,'') IS NULL AND line_no IS NULL) THEN id END) AS group_id
  FROM filtered
), eligible AS (
  SELECT * FROM ranked WHERE disposition=?
), matching AS (
  SELECT group_id, MIN(urgency) AS place FROM eligible WHERE matches=1 GROUP BY group_id
)`;

/**
 * Builds the SQL that pages the matching groups and counts the facets.
 *
 * @param {boolean} compact - Closed groups need a representative and selection sites
 * @param {boolean} detail - Expand one scoped group
 * @param {string} sites - SQL aggregation of sites by finding ID
 * @returns {string} The common table expressions
 */
function page(compact, detail, sites) {
  const members = compact
    ? `SELECT 'item', ${sites}, 0, MIN(id), group_id, 1, MIN(recurrence), MIN(place) FROM eligible JOIN page USING(group_id) GROUP BY group_id`
    : "SELECT 'item', NULL, 0, id, group_id, matches, recurrence, place FROM eligible JOIN page USING(group_id)";
  return `page AS (
  SELECT group_id, place FROM matching ${detail ? 'WHERE group_id=?' : ''} ORDER BY place, group_id LIMIT ? OFFSET ?
), output(kind, label, amount, item_id, group_id, matches, recurrence, place) AS (
  ${members}
  UNION ALL SELECT 'total', NULL, COUNT(*), NULL,NULL,0,0,0 FROM matching
  UNION ALL SELECT 'status', disposition, COUNT(*), NULL,NULL,0,0,0 FROM filtered WHERE matches=1 GROUP BY disposition
  UNION ALL SELECT DISTINCT 'project', project, 0,NULL,NULL,0,0,0 FROM filtered
  UNION ALL SELECT DISTINCT 'severity', severity, 0,NULL,NULL,0,0,0 FROM filtered
  UNION ALL SELECT DISTINCT 'category', category, 0,NULL,NULL,0,0,0 FROM filtered
)`;
}

/** All matching shares the export eligibility check across a source.
 * @param {string} sites - SQL aggregation of sites by finding ID
 * @returns {string} The compact match selection
 */
const selection =
  sites => `output(kind, label, amount, item_id, group_id, matches, recurrence, place) AS (
  SELECT 'item', ${sites}, 0, MIN(id), MIN(group_id), 1, 0, 0
  FROM eligible WHERE matches=1 GROUP BY project_id, source_digest, private_context
)`;

/**
 * Reads one page of finding groups with the facet counts.
 *
 * @param {Store} store - Registry database
 * @param {{where:string,params:SqlValue[]}} scope - Visibility predicate
 * @param {GroupQuery} options - Group page or selection
 * @returns {Promise<{ items: Row[], facets:
 * Record<string, string[]>, counts: Record<string, number>, total: number }>}
 * The page's rows, facet values, counts and total
 */
export async function groupedRows(store, { where, params }, options) {
  const fields = projection(store, Boolean(options.search?.trim()), where);
  const match = predicate(options, params);
  const sites =
    store.driver === 'postgres'
      ? 'CAST(json_object_agg(id, site) AS TEXT)'
      : 'json_group_object(id, site)';
  params.push(options.status ?? 'Open');
  const all = options.grouped === 'selection';
  if (!all && options.groupId) {
    params.push(options.groupId);
  }
  if (!all) {
    params.push(options.limit, options.offset ?? 0);
  }
  const rows = await store.all(
    `WITH visible AS (${fields}),
    filtered AS (SELECT *, CASE WHEN ${match} THEN 1 ELSE 0 END AS matches FROM visible),
    ${groups}, ${all ? selection(sites) : page(match === '1=1' && !options.groupId, Boolean(options.groupId), sites)}
    SELECT o.*, f.*, j.title AS work_title, fix.state AS fix_state, fix.review_status AS fix_review,
    CASE WHEN NOT EXISTS (SELECT 1 FROM job_personal_context c WHERE c.job_id=fix.id) THEN fix.title END AS fix_title, p.name AS project_name, p.source, p.source_kind
    FROM output o LEFT JOIN review_followups f ON f.id=o.item_id
    LEFT JOIN projects p ON p.id=f.project_id
    LEFT JOIN jobs j ON j.id=f.work_id AND j.project_id=f.project_id
    LEFT JOIN jobs fix ON fix.id=f.job_id AND fix.project_id=f.project_id
    ORDER BY o.place, o.group_id, o.matches DESC, f.id`,
    params
  );
  const facets = /** @type {Record<string,string[]>} */ ({
    category: [],
    severity: [],
    project: [],
  });
  const counts = /** @type {Record<string,number>} */ ({});
  let total = 0;
  const items = [];
  for (const row of rows) {
    if (row.kind === 'item') {
      items.push(row);
    } else if (row.kind === 'total') {
      total = Number(row.amount);
    } else if (row.kind === 'status') {
      counts[row.label] = Number(row.amount);
    } else if (row.label) {
      facets[row.kind].push(row.label);
    }
  }
  return { items, facets, counts, total };
}
