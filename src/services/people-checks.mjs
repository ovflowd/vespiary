import { invalid, conflict, notFound } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';

import { landingApprovers, rememberLost } from './landing-approvers.mjs';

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
 * Throws unless a person exists.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The person's id
 * @returns {Promise<void>}
 */
export const assertPerson = async ({ store }, id) => {
  const row = await store.get('SELECT id FROM people WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`person ${id} not found`);
  }
};

/**
 * Rejects names and aliases that would point at two people: each one, in any
 * case, names exactly one person, so chat and the orchestrator never guess.
 * Names the person already holds are not checked again, so people whose names
 * clashed before the check existed can still be edited.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} names - The person's name and aliases
 * @param {string | null} selfId - The person claiming them, if they exist
 * @param {string[]} [held] - The name and aliases the person has now
 * @returns {Promise<void>}
 */
export const assertAliasesFree = async (
  { store },
  names,
  selfId,
  held = []
) => {
  const keys = names.map(nameKey);

  if (new Set(keys).size !== keys.length) {
    throw invalid('a name or alias is given twice');
  }

  const heldKeys = new Set(held.map(nameKey));
  const claimed = keys.filter(key => !heldKeys.has(key));

  if (claimed.length === 0) {
    return;
  }

  const rows = await store.all('SELECT id, name, aliases FROM people');

  for (const row of rows) {
    if (row.id === selfId) {
      continue;
    }

    const taken = [row.name, ...fromJson(row.aliases, [])];
    const clash = taken.find(name => claimed.includes(nameKey(name)));

    if (clash) {
      throw conflict(`${clash} already names ${row.name}`);
    }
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

/**
 * How many people have the owner role, the given one left out.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} exceptId - The person not to count
 * @returns {Promise<number>} The other owners
 */
const otherOwners = async ({ store }, exceptId) => {
  const rows = await store.all('SELECT id, roles FROM people WHERE id <> ?', [
    exceptId,
  ]);

  return rows.filter(row => fromJson(row.roles, []).includes('owner')).length;
};

/**
 * Refuses to take the owner role from the last person who has it, by a role
 * change or by removing them: owners are the dashboard's admins and the only
 * people who manage people from chat. Call it after `lockPeople`.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person} person - The person as they are
 * @param {readonly string[]} roles - Their new roles, none when they are
 * removed
 * @returns {Promise<void>}
 */
export const assertOwnerLeft = async (deps, person, roles) => {
  const losing = person.roles.includes('owner') && !roles.includes('owner');

  if (!losing) {
    return;
  }

  const others = await otherOwners(deps, person.id);

  if (others === 0) {
    throw conflict(
      `${person.name} is the last owner, and nobody could manage people or the dashboard without one: make someone else an owner first`
    );
  }
};

/**
 * Runs a change and refuses it, inside its transaction, when it leaves no
 * owner with a passkey where one had one: nobody could then manage the
 * dashboard from it. The dashboard's changes use it; the CLI's socket need
 * not, since it can always make a new invite, so a change without a `what`
 * just runs. Owners who lose their access this way count as approvers of
 * landings for another day.
 *
 * @template T
 * @param {ServiceDeps} deps - The store
 * @param {string | null} what - The change, for the error; null for none
 * @param {() => Promise<T>} change - The change
 * @returns {Promise<T>} What the change returned
 */
export const keepingOwnerAccess = async (deps, what, change) => {
  const before = await landingApprovers(deps);
  const result = await change();
  const after = await landingApprovers(deps);

  if (what && before.length > 0 && after.length === 0) {
    throw conflict(
      `${what} would leave no owner with a passkey, and nobody could manage the dashboard: give an owner a passkey first, or do it on the server with the CLI`
    );
  }

  await rememberLost(deps, before, after);

  return result;
};
