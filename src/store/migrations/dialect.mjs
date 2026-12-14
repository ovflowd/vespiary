/** Column types each dialect writes for a token in the portable DDL. */
const TOKENS = {
  sqlite: {
    '{{SERIAL}}': 'INTEGER PRIMARY KEY AUTOINCREMENT',
    '{{JSON}}': 'TEXT',
    '{{BLOB}}': 'BLOB',
    '{{REAL}}': 'REAL',
  },
  postgres: {
    '{{SERIAL}}': 'BIGSERIAL PRIMARY KEY',
    '{{JSON}}': 'JSONB',
    '{{BLOB}}': 'BYTEA',
    '{{REAL}}': 'DOUBLE PRECISION',
  },
};

/**
 * Replaces the type tokens of a DDL template with one dialect's types.
 *
 * @param {string} template - DDL with `{{TOKEN}}` column types
 * @param {keyof typeof TOKENS} driver - The dialect
 * @returns {string} The DDL for that dialect
 */
const expand = (template, driver) =>
  Object.entries(TOKENS[driver]).reduce(
    (sql, [token, type]) => sql.replaceAll(token, type),
    template
  );

/**
 * Expands one portable DDL template into both dialects.
 *
 * @param {string} template - DDL with `{{TOKEN}}` column types
 * @returns {{ sqlite: string, postgres: string }} The DDL per dialect
 */
export const dialects = template => ({
  sqlite: expand(template, 'sqlite'),
  postgres: expand(template, 'postgres'),
});
