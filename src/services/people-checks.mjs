import { invalid, conflict, notFound } from '#core/errors.mjs';

import { fromJson } from './utils.mjs';

/** @import { Person, ServiceDeps } from './types.d.ts' */

/**
 * Lowercases a name for comparing names and aliases.
 *
 * @param {string} name - A name or alias
 * @returns {string} The key
 */
export const nameKey = name => name.trim().toLowerCase();

/**
 * Rejects names and aliases that would point at two people: each one, in any
 * case, names exactly one person, so chat and the orchestrator never guess.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} names - The person's name and aliases
 * @param {string | null} selfId - The person claiming them, if they exist
 * @returns {Promise<void>}
 */
export const assertAliasesFree = async ({ store }, names, selfId) => {
  const keys = names.map(nameKey);

  if (new Set(keys).size !== keys.length) {
    throw invalid('a name or alias is given twice');
  }

  const rows = await store.all('SELECT id, name, aliases FROM people');

  for (const row of rows) {
    if (row.id === selfId) {
      continue;
    }

    const taken = [row.name, ...fromJson(row.aliases, [])];
    const clash = taken.find(name => keys.includes(nameKey(name)));

    if (clash) {
      throw conflict(`${clash} already names ${row.name}`);
    }
  }
};

/**
 * Rejects permissions naming a project that does not exist, so a typo never
 * silently narrows (or seems to widen) what someone may do.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person['permissions']} permissions - The permissions to store
 * @returns {Promise<void>}
 */
export const assertProjectsKnown = async ({ store }, permissions) => {
  if (!permissions?.projects?.length) {
    return;
  }

  const rows = await store.all('SELECT id, name FROM projects');
  const known = new Set(rows.flatMap(row => [row.id, row.name]));
  const missing = permissions.projects.filter(name => !known.has(name));

  if (missing.length > 0) {
    throw invalid(`unknown project ${missing.join(', ')}`);
  }
};

/**
 * Reads the project an action is about, by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | undefined} idOrName - The project's id or name, if the
 * action is about one
 * @returns {Promise<{ id: string, name: string } | undefined>} Its id and
 * name, or undefined for none
 */
export const projectRef = async ({ store }, idOrName) => {
  if (!idOrName) {
    return undefined;
  }

  const row = await store.get(
    'SELECT id, name FROM projects WHERE id = ? OR name = ?',
    [idOrName, idOrName]
  );

  if (!row) {
    throw notFound(`project ${idOrName} not found`);
  }

  return { id: row.id, name: row.name };
};
