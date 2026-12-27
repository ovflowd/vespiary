import { invalid } from '#core/errors.mjs';

/** @import { Person, ServiceDeps } from './types.d.ts' */

/**
 * Lowercases a name for comparing names and aliases.
 *
 * @param {string} name - A name or alias
 * @returns {string} The key
 */
export const nameKey = name => name.trim().toLowerCase();

/**
 * Serializes changes to people. Names, aliases and identities are unique only
 * through the checks below, and PostgreSQL's READ COMMITTED would let two
 * concurrent writes both pass them; sqlite's BEGIN IMMEDIATE already
 * serializes writers. Call it first inside the transaction.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<void>}
 */
export const lockPeople = async ({ store }) => {
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.people'))"
    );
  }
};

/**
 * Rejects permissions naming a project that does not exist, so a typo never
 * silently narrows (or seems to widen) what someone may do. Projects the
 * person was already scoped to pass even when deleted since, so an unrelated
 * edit does not fail on them.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person['permissions']} permissions - The permissions to store
 * @param {Person['permissions']} [stored] - The permissions stored now
 * @returns {Promise<void>}
 */
export const assertProjectsKnown = async ({ store }, permissions, stored) => {
  const kept = new Set(stored?.projects ?? []);
  const added = (permissions?.projects ?? []).filter(name => !kept.has(name));

  if (added.length === 0) {
    return;
  }

  const rows = await store.all('SELECT id, name FROM projects');
  const known = new Set(rows.flatMap(row => [row.id, row.name]));
  const missing = added.filter(name => !known.has(name));

  if (missing.length > 0) {
    throw invalid(`unknown project ${missing.join(', ')}`);
  }
};
