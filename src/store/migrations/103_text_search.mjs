/** @import { MigrationContext, Queryable } from '../types.d.ts' */

/**
 * Lets the search of jobs and logs find text without reading all of it.
 *
 * Triggers keep it, not the code: several services write jobs, and members on
 * an older version do too while a cluster updates. Text is stored in lower
 * case, by the same function a search lowers its words with. Prompts are apart
 * from the short columns, since a job gets its branch when it starts and its
 * prompt never changes with it.
 */
export const id = '103_text_search';

// The words of a prompt are indexed, not the prompt again. FTS5 can only take
// a row out when it is told the text that went in. `case_sensitive`, as the
// letters are lowered already and FTS5 would also take some for others, such
// as ς for σ. A deleted job or a former prompt leaves its row here without a
// name: the words stay in the index until `forgetDeleted` has merged it.
export const sqlite = `
CREATE TABLE job_search (
  id INTEGER PRIMARY KEY,
  job_id TEXT UNIQUE,
  title TEXT,
  branch TEXT,
  gone_at INTEGER
);
CREATE VIRTUAL TABLE job_prompts USING fts5(
  prompt, content='', tokenize='trigram case_sensitive 1'
);
INSERT INTO job_search (job_id, title, branch)
  SELECT id, lower(title), lower(branch) FROM jobs ORDER BY id;
INSERT INTO job_prompts (rowid, prompt)
  SELECT s.id, lower(j.prompt) FROM job_search s JOIN jobs j ON j.id = s.job_id
  ORDER BY s.id;
CREATE TRIGGER search_new_job AFTER INSERT ON jobs BEGIN
  INSERT INTO job_search (job_id, title, branch)
    VALUES (new.id, lower(new.title), lower(new.branch));
  INSERT INTO job_prompts (rowid, prompt)
    SELECT id, lower(new.prompt) FROM job_search WHERE job_id = new.id;
END;
CREATE TRIGGER search_renamed_job AFTER UPDATE OF title, branch ON jobs
WHEN new.title IS NOT old.title OR new.branch IS NOT old.branch BEGIN
  UPDATE job_search SET title = lower(new.title), branch = lower(new.branch)
    WHERE job_id = new.id;
END;
CREATE TRIGGER search_new_prompt AFTER UPDATE OF prompt ON jobs
WHEN new.prompt IS NOT old.prompt BEGIN
  INSERT INTO job_prompts (job_prompts, rowid, prompt)
    SELECT 'delete', id, lower(old.prompt) FROM job_search WHERE job_id = new.id;
  UPDATE job_search SET job_id = NULL, title = NULL, branch = NULL,
    gone_at = unixepoch()
    WHERE job_id = new.id;
  INSERT INTO job_search (job_id, title, branch)
    VALUES (new.id, lower(new.title), lower(new.branch));
  INSERT INTO job_prompts (rowid, prompt)
    SELECT id, lower(new.prompt) FROM job_search WHERE job_id = new.id;
END;
CREATE TRIGGER search_deleted_job AFTER DELETE ON jobs BEGIN
  INSERT INTO job_prompts (job_prompts, rowid, prompt)
    SELECT 'delete', id, lower(old.prompt) FROM job_search WHERE job_id = old.id;
  UPDATE job_search SET job_id = NULL, title = NULL, branch = NULL,
    gone_at = unixepoch()
    WHERE job_id = old.id;
END;
`;

// Tables of their own: a job is updated all the time, and each update would
// put its whole prompt into the index again. Prompts are not compressed, as
// PostgreSQL reads every one it finds in the index once more.
//
// An older leader may still be at work. The lock comes first: without it, the
// foreign keys wait for a job that a transaction has locked, and that one for
// the table to write the job.
export const postgres = `
LOCK TABLE jobs IN EXCLUSIVE MODE;
CREATE TABLE job_search (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  branch TEXT
);
CREATE TABLE job_prompts (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL
) WITH (toast_tuple_target = 8160);
ALTER TABLE job_prompts ALTER COLUMN prompt SET STORAGE EXTERNAL;
INSERT INTO job_search SELECT id, lower(title), lower(branch) FROM jobs ORDER BY id;
INSERT INTO job_prompts SELECT id, lower(prompt) FROM jobs ORDER BY id;
CREATE FUNCTION search_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO job_search VALUES (NEW.id, lower(NEW.title), lower(NEW.branch));
    INSERT INTO job_prompts VALUES (NEW.id, lower(NEW.prompt));
    RETURN NULL;
  END IF;
  IF (NEW.title, NEW.branch) IS DISTINCT FROM (OLD.title, OLD.branch) THEN
    UPDATE job_search SET title = lower(NEW.title), branch = lower(NEW.branch)
      WHERE job_id = NEW.id;
  END IF;
  IF NEW.prompt IS DISTINCT FROM OLD.prompt THEN
    UPDATE job_prompts SET prompt = lower(NEW.prompt) WHERE job_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER search_job AFTER INSERT OR UPDATE OF title, branch, prompt ON jobs
FOR EACH ROW EXECUTE FUNCTION search_job();
`;

/**
 * The indexes on PostgreSQL. The title of a request can be the first words of
 * a private chat, so its events stay out and are read as before. They are
 * built in the order in which a transaction writes the tables, events last,
 * so that neither waits for the other.
 */
const INDEXES = {
  job_prompts_text: 'job_prompts USING gin (prompt OPS)',
  audit_text:
    'audit USING gin (action OPS, actor OPS, target OPS, (data::text) OPS)',
  events_text: `events USING gin (type OPS, (data::text) OPS)
    WITH (gin_pending_list_limit = 256)
    WHERE subject_kind IS DISTINCT FROM 'request'`,
};

/**
 * Builds the indexes that PostgreSQL needs its extension `pg_trgm` for. Where
 * it is missing or the role may not add or use it, a search reads all text as
 * before, and the next start after an administrator changed that builds them.
 *
 * @param {Queryable} db - The migration's transaction
 * @param {MigrationContext} context - The driver
 * @returns {Promise<void>}
 */
export const backfill = async (db, { driver }) => {
  if (driver !== 'postgres') {
    return;
  }

  // In `public`, not in the schema of this store: dropping a schema would take
  // the extension and the indexes of every other one along.
  await db.exec(`DO $$ BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
  EXCEPTION WHEN OTHERS THEN NULL;
  END $$`);
  const extension = await db.get(
    `SELECT quote_ident(n.nspname) AS name FROM pg_extension e
     JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm' AND has_schema_privilege(n.oid, 'USAGE')`
  );

  if (!extension) {
    return;
  }

  for (const [name, definition] of Object.entries(INDEXES)) {
    const existing = await db.get('SELECT to_regclass(?) AS found', [name]);

    if (!existing?.found) {
      const [table] = definition.split(' ');

      await db.exec(
        `CREATE INDEX ${name} ON ${definition.replaceAll('OPS', `${extension.name}.gin_trgm_ops`)}`
      );
      // Else the first searches are planned without knowing the text.
      await db.exec(`ANALYZE ${table}`);
    }
  }
};

export const repeatBackfill = true;
