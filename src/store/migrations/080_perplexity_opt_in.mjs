import { selectsPerplexity } from '#config/perplexity.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

/** @import { MigrationContext, Queryable } from '../types.d.ts' */

export const id = '080_perplexity_opt_in';
export const sqlite = '';
export const postgres = sqlite;

/**
 * @param {Queryable} db - Migration transaction
 * @returns {Promise<boolean>} Whether an account, a job or a role uses it
 */
const usesPerplexity = async db => {
  const used = await db.get(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM accounts WHERE provider = 'perplexity')
      OR EXISTS (SELECT 1 FROM jobs WHERE provider = 'perplexity')`
  );
  if (used) {
    return true;
  }
  const roles = await db.all(
    `SELECT value FROM settings WHERE key IN ('orchestrator', 'swarm', 'mergeQueue')
     UNION ALL SELECT provider_overrides FROM projects
     WHERE CAST(provider_overrides AS TEXT) LIKE '%perplexity%'`
  );
  return roles.some(({ value }) =>
    selectsPerplexity(
      typeof value === 'string' ? parseJsonOrNull(value) : value
    )
  );
};

/**
 * Keep it on for installations that use it. A stored `true` says nothing: any
 * change to the providers stored it as the default up to 0.3.0-rc.5.
 * @param {Queryable} db - Migration transaction
 * @param {MigrationContext} context - Dialect and timestamp
 */
export const backfill = async (db, { driver, now }) => {
  const row = await db.get(
    `SELECT value FROM settings WHERE key = 'providers'${driver === 'postgres' ? ' FOR UPDATE' : ''}`
  );
  const value =
    typeof row?.value === 'string' ? parseJsonOrNull(row.value) : row?.value;
  const providers = isPlainObject(value) ? value : {};
  const perplexity = isPlainObject(providers.perplexity)
    ? providers.perplexity
    : undefined;
  if (perplexity?.enabled === false) {
    return;
  }

  const enabled = await usesPerplexity(db);
  if (enabled === (perplexity?.enabled ?? false)) {
    return;
  }

  await db.run(
    `INSERT INTO settings (key, value, version, updated_at) VALUES ('providers', ?, 1, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value,
        version = settings.version + 1, updated_at = excluded.updated_at`,
    [
      JSON.stringify({ ...providers, perplexity: { ...perplexity, enabled } }),
      now,
    ]
  );
};
