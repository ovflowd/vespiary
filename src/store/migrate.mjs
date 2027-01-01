import { PG_MIGRATION_LOCK, UNLIMITED } from './constants.mjs';
import { MIGRATIONS } from './migrations/index.mjs';

/**
 * @import { Logger } from 'pino'
 * @import {
 *   MigrateOptions,
 *   Migration,
 *   Queryable,
 *   Store,
 * } from './types.d.ts'
 */

/**
 * Serializes migrating cluster members on an advisory lock held until the
 * transaction ends (SQLite already runs one transaction at a time).
 *
 * @param {Store} store - The store being migrated
 * @param {Queryable} db - The open transaction
 * @returns {Promise<void>}
 */
const lockMigrations = async (store, db) => {
  if (store.driver === 'postgres') {
    await db.get('SELECT pg_advisory_xact_lock(?)', [PG_MIGRATION_LOCK]);
  }
};

/**
 * Applies one migration in its own transaction unless it was applied before:
 * its DDL, then its backfill.
 *
 * @param {Store} store - The store being migrated
 * @param {Migration} migration - The migration
 * @param {Logger} [log] - Told when one starts and how long it took
 * @returns {Promise<boolean>} Whether this call applied it
 */
const applyMigration = async (store, migration, log) => {
  const started = performance.now();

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

    // Before the work: nothing else says why the daemon does not answer yet.
    log?.info({ migration: migration.id }, 'applying migration');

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

  const applied = await store.tx(applyPending, UNLIMITED);

  if (applied) {
    log?.info(
      { migration: migration.id, ms: Math.round(performance.now() - started) },
      'applied migration'
    );
  }

  return applied;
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
  }, UNLIMITED);

/**
 * Applies pending migrations in order, each in its own transaction, and
 * records them in `schema_migrations`. A migration applied before runs its
 * backfill again when it asks to.
 *
 * @param {Store} store - The store to migrate
 * @param {MigrateOptions} [options] - The migrations to apply (default: all),
 * and a log that names each one applied to a database that had some before
 * @returns {Promise<string[]>} The ids applied by this call
 */
export const migrate = async (store, options = {}) => {
  const migrations = options.migrations ?? MIGRATIONS;

  const upgrade = await store.tx(async db => {
    await lockMigrations(store, db);
    await db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)'
    );

    const before = await db.get('SELECT 1 FROM schema_migrations LIMIT 1');

    return Boolean(before);
  }, UNLIMITED);
  // A new database runs every migration in an instant: one line says so.
  const log = upgrade ? options.log : undefined;

  /** @type {string[]} */
  const applied = [];

  for (const migration of migrations) {
    const done = await applyMigration(store, migration, log);

    if (done) {
      applied.push(migration.id);
    } else if (migration.repeatBackfill) {
      await repeatBackfill(store, migration);
    }
  }

  return applied;
};
