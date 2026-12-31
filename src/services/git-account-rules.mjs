import { conflict, invalid } from '#core/errors.mjs';

import { findAccountRow } from './git-records.mjs';
import { assertPerson, lockPeople } from './people-checks.mjs';

/** @import { GitScope } from './git-records.mjs' */

/** How many accounts a person can connect. */
const OWN_ACCOUNTS_MAX = 20;

/**
 * Refuses a label that finds another account already.
 *
 * @param {GitScope} deps - The store
 * @param {string | undefined} label - The label wanted, if any
 * @param {string} [current] - The label the account has
 * @returns {Promise<void>}
 */
export const refuseTakenLabel = async (deps, label, current) => {
  if (label === undefined || label === current) {
    return;
  }

  const existing = await findAccountRow(deps, label);
  if (existing) {
    throw conflict(`git account ${label} already exists`);
  }
};

/**
 * A host's default serves every project there, in versions before people had
 * accounts too, so a person's is never one.
 *
 * @param {GitScope} deps - Whose account
 * @param {{ isDefault?: boolean }} data - What is saved
 * @returns {void}
 */
export const assertNoDefault = ({ personId }, { isDefault }) => {
  if (personId && isDefault) {
    throw invalid("a person's Git account is no default for projects");
  }
};

/**
 * Refuses an account of a person who is gone, as a sign-in can end after they
 * were removed, or who has too many.
 *
 * @param {GitScope} deps - The store
 * @param {string} personId - Whose account
 * @returns {Promise<void>}
 */
export const assertMayConnect = async (deps, personId) => {
  await lockPeople(deps);
  await assertPerson(deps, personId);
  const row = await deps.store.get(
    'SELECT COUNT(*) AS n FROM git_accounts WHERE person_id = ?',
    [personId]
  );

  if (Number(row?.n) >= OWN_ACCOUNTS_MAX) {
    throw conflict(
      `you can connect at most ${OWN_ACCOUNTS_MAX} Git accounts: remove one first`
    );
  }
};
