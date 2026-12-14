import { MIGRATIONS } from "./migrations/index.js";

/** @import { Store } from './types.js' */

// Arbitrary constant: members migrating at the same time serialize on this advisory lock.
const PG_MIGRATION_LOCK = 770_001;

/**
 * Applies pending migrations in order, each in its own transaction, and records them in `schema_migrations`.
 * @param {Store} store
 * @param {{ migrations?: { id: string, sqlite: string, postgres: string }[] }} [options]
 * @returns {Promise<string[]>} ids applied by this call
 */
export async function migrate(store, options = {}) {
  const migrations = options.migrations ?? MIGRATIONS;
  await store.tx(async (db) => {
    if (store.driver === "postgres") await db.get("SELECT pg_advisory_xact_lock(?)", [PG_MIGRATION_LOCK]);
    await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)");
  });
  /** @type {string[]} */
  const applied = [];
  for (const migration of migrations) {
    const done = await store.tx(async (db) => {
      if (store.driver === "postgres") await db.get("SELECT pg_advisory_xact_lock(?)", [PG_MIGRATION_LOCK]);
      const existing = await db.get("SELECT id FROM schema_migrations WHERE id = ?", [migration.id]);
      if (existing) return false;
      await db.exec(store.driver === "postgres" ? migration.postgres : migration.sqlite);
      await db.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [migration.id, Date.now()]);
      return true;
    });
    if (done) applied.push(migration.id);
  }
  return applied;
}
