const TOKENS = {
  sqlite: {
    "{{SERIAL}}": "INTEGER PRIMARY KEY AUTOINCREMENT",
    "{{JSON}}": "TEXT",
    "{{BLOB}}": "BLOB",
    "{{REAL}}": "REAL",
  },
  postgres: {
    "{{SERIAL}}": "BIGSERIAL PRIMARY KEY",
    "{{JSON}}": "JSONB",
    "{{BLOB}}": "BYTEA",
    "{{REAL}}": "DOUBLE PRECISION",
  },
};

/**
 * Expands one portable DDL template into both dialects.
 * @param {string} template
 * @returns {{ sqlite: string, postgres: string }}
 */
export function dialects(template) {
  /** @param {'sqlite' | 'postgres'} driver */
  const expand = (driver) =>
    Object.entries(TOKENS[driver]).reduce((sql, [token, type]) => sql.replaceAll(token, type), template);
  return { sqlite: expand("sqlite"), postgres: expand("postgres") };
}
