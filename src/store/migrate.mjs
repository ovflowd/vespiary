import { PG_MIGRATION_LOCK } from './constants.mjs';
import { MIGRATIONS } from './migrations/index.mjs';

/**
 * @import {
 *   MigrateOptions,
 *   Migration,
 *   Queryable,
 *   Store,
 * } from './types.d.ts'
 */

/**
 * Serializes migrating cluster members on an advisory lock held until the
 * transaction ends (SQLite already runs one transaction at a time). A time
 * limit for statements that the role or the database has does not apply: an
 * upgrade that runs into it would do so at every start.
 *
 * @param {Store} store - The store being migrated
 * @param {Queryable} db - The open transaction
 * @returns {Promise<void>}
 */
const lockMigrations = async (store, db) => {
  if (store.driver === 'postgres') {
    await db.exec('SET LOCAL statement_timeout = 0');
    await db.get('SELECT pg_advisory_xact_lock(?)', [PG_MIGRATION_LOCK]);
  }
};

/**
 * Applies one migration in its own transaction unless it was applied before:
 * its DDL, then its backfill.
 *
 * @param {Store} store - The store being migrated
 * @param {Migration} migration - The migration
 * @returns {Promise<boolean>} Whether this call applied it
 */
const applyMigration = (store, migration) => {
  /**
   * Checks and records the migration under the transaction lock.
   * @param {Queryable} db - The open transaction
   * @returns {Promise<boolean>} Whether this call applied the migration
   */
  const applyPending = async db => {
    await lockMigrations(store, db);

    const existing = await db.get(
      'SELECT id FROM schema_migrations WHERE id IN (?, ?, ?)',
      [
        migration.id,
        migration.previousId ?? migration.id,
        migration.developmentId ?? migration.id,
      ]
    );

    if (existing) {
      return false;
    }

    let appliedAt;
    if (migration.replaces) {
      const previous = await db.get(
        'SELECT applied_at FROM schema_migrations WHERE id = ?',
        [migration.replaces]
      );
      appliedAt = previous?.applied_at;
    }
    if (appliedAt === undefined) {
      await db.exec(
        store.driver === 'postgres' ? migration.postgres : migration.sqlite
      );

      if (migration.backfill) {
        await migration.backfill(db, { driver: store.driver, now: Date.now() });
      }
    }

    await db.run(
      'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
      [migration.id, appliedAt ?? Date.now()]
    );

    return true;
  };

  return store.tx(applyPending);
};

/**
 * Runs an applied migration's backfill again, for rows that cluster members
 * still on an older version wrote after it was applied.
 *
 * @param {Store} store - The store being migrated
 * @param {Migration} migration - The migration
 * @returns {Promise<void>}
 */
const repeatBackfill = (store, migration) =>
  store.tx(async db => {
    await lockMigrations(store, db);
    await migration.backfill?.(db, { driver: store.driver, now: Date.now() });
  });

/**
 * Applies pending migrations in order, each in its own transaction, and
 * records them in `schema_migrations`. A migration applied before runs its
 * backfill again when it asks to.
 *
 * @param {Store} store - The store to migrate
 * @param {MigrateOptions} [options] - The migrations to apply (default: all)
 * @returns {Promise<string[]>} The ids applied by this call
 */
export const migrate = async (store, options = {}) => {
  const migrations = options.migrations ?? MIGRATIONS;

  await store.tx(async db => {
    await lockMigrations(store, db);
    await db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)'
    );
  });

  /** @type {string[]} */
  const applied = [];

  for (const migration of migrations) {
    const done = await applyMigration(store, migration);

    if (done) {
      applied.push(migration.id);
    } else if (migration.repeatBackfill) {
      await repeatBackfill(store, migration);
    }
  }

  return applied;
};
