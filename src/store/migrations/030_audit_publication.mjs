export const id = '030_audit_publication';

// Preserve the order of existing pages. Triggers cover writes from older
// daemons during a rolling upgrade. The counter survives retention pruning.
const schema = `
ALTER TABLE audit ADD COLUMN publication BIGINT;
WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS publication FROM audit
)
UPDATE audit SET publication = ranked.publication
FROM ranked WHERE audit.id = ranked.id;
CREATE UNIQUE INDEX audit_publication ON audit (publication);

CREATE TABLE audit_counter (published BIGINT NOT NULL);
INSERT INTO audit_counter SELECT COUNT(*) FROM audit;
`;

export const sqlite = `${schema}
CREATE TRIGGER publish_audit AFTER INSERT ON audit
BEGIN
  UPDATE audit_counter SET published = published + 1;
  UPDATE audit SET publication = (SELECT published FROM audit_counter)
    WHERE id = NEW.id;
END;
`;

// PostgreSQL sequences can commit out of order. Updating a shared row holds
// the lock until commit, so no higher publication can become visible first.
export const postgres = `${schema}
ALTER TABLE audit ALTER COLUMN publication SET NOT NULL;
CREATE FUNCTION publish_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE audit_counter SET published = published + 1
    RETURNING published INTO NEW.publication;
  RETURN NEW;
END;
$$;
CREATE TRIGGER publish_audit BEFORE INSERT ON audit
FOR EACH ROW EXECUTE FUNCTION publish_audit();
`;
