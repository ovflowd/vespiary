export const id = '104_page_sums';

// The lists of jobs page by id within a state, and the tasks read only jobs
// with issues. The sums of usage first ask which priced models were used.
// Without the second index SQLite would read a state of all projects for the
// jobs of one. It also does what `jobs_project` did.
const indexes = `
CREATE INDEX jobs_state_page ON jobs(state, id);
CREATE INDEX jobs_project_state_page ON jobs(project_id, state, id);
DROP INDEX jobs_project;
CREATE INDEX usage_model ON usage(model);
`;

// The review numbers need three things of each series: the blockers of every
// reviewed round, how many reports there were and how many were declined. Next
// to the rounds themselves, which are most of a row, they take a full read of
// all series. Triggers keep them, so that no writer can forget to.
const numbers = `
ALTER TABLE jobs ADD COLUMN review_counts TEXT;
CREATE INDEX jobs_review_counts ON jobs(updated_at DESC, id, project_id, review_status, review_counts) WHERE review_status IS NOT NULL;
`;

/**
 * The numbers of a series in SQLite, as `[blockers per round, reports, declined]`.
 *
 * @param {string} data - The column with the series
 * @returns {string} The expression
 */
const counted = data => `(
  SELECT json_array(
    json_group_array(json_array_length(value, '$.blockers')) FILTER (WHERE value ->> '$.reviewedSha' <> ''),
    COUNT(*) FILTER (WHERE value ->> '$.reviewedSha' <> '' OR value -> '$.declined' IS NOT NULL),
    COUNT(*) FILTER (WHERE value ->> '$.declined'))
  FROM json_each(${data}, '$.history') WHERE type = 'object')`;

export const sqlite = `
${indexes}
CREATE INDEX jobs_linked ON jobs(id, project_id) WHERE json_array_length(issue_links, '$.issues') > 0;
${numbers}
UPDATE jobs SET review_counts = ${counted('review_data')} WHERE review_data IS NOT NULL;
CREATE TRIGGER count_new_review AFTER INSERT ON jobs WHEN NEW.review_data IS NOT NULL
BEGIN
  UPDATE jobs SET review_counts = ${counted('NEW.review_data')} WHERE id = NEW.id;
END;
CREATE TRIGGER count_review AFTER UPDATE OF review_data ON jobs
BEGIN
  UPDATE jobs SET review_counts = ${counted('NEW.review_data')} WHERE id = NEW.id;
END;
`;

// PostgreSQL refuses to read the escaped NUL and half characters an older
// version stored. No count needs any text, so the trigger reads no escapes.
//
// An older leader may still be at work. The strongest lock comes first: raised
// later, it deadlocks with a transaction that has read jobs and now writes.
// The index on usage needs only a lock that lets readers go on: they may hold
// usage already and wait for the jobs.
export const postgres = `
LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE;
${indexes}
CREATE INDEX jobs_linked ON jobs(id, project_id) WHERE jsonb_array_length(issue_links -> 'issues') > 0;
${numbers}
CREATE FUNCTION count_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  history json := replace(NEW.review_data, '\\u', '/u')::json -> 'history';
BEGIN
  SELECT json_build_array(
    COALESCE(json_agg(json_array_length(round -> 'blockers') ORDER BY place) FILTER (WHERE reviewed), '[]'),
    COUNT(*) FILTER (WHERE reviewed OR round -> 'declined' IS NOT NULL),
    COUNT(*) FILTER (WHERE (round -> 'declined')::text = 'true'))
  INTO NEW.review_counts
  FROM (
    SELECT round, place, COALESCE((round -> 'reviewedSha')::text NOT IN ('""', 'null'), false) AS reviewed
    FROM json_array_elements(CASE json_typeof(history) WHEN 'array' THEN history END) WITH ORDINALITY AS rounds(round, place)
  ) AS rounds;
  RETURN NEW;
END $$;
CREATE TRIGGER count_review BEFORE INSERT OR UPDATE OF review_data ON jobs
FOR EACH ROW WHEN (NEW.review_data IS NOT NULL OR NEW.review_counts IS NOT NULL) EXECUTE FUNCTION count_review();
UPDATE jobs SET review_data = review_data WHERE review_data IS NOT NULL;
`;
