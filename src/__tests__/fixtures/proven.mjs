/** @import { Services } from '#services/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */

/**
 * Proves a person's chat accounts, as after each sent a link code of their own. With the
 * store they are of long standing, so nobody hears of them as new.
 *
 * @param {Services} services - The people service
 * @param {string} id - The person
 * @param {Store} [store] - Theirs
 * @returns {Promise<any>} The person
 */
export const proveAccounts = async (services, id, store) => {
  const { identities } = await services.people.get(id);
  const accounts = Object.entries(identities).flatMap(([platform, ids]) =>
    ids.map(account => [/** @type {any} */ (platform), account])
  );

  for (const [platform, account] of accounts) {
    const { code } = await services.people.createLinkCode(id, { by: id });
    await services.people.redeemLinkCode(code, platform, account);
  }

  const person = await services.people.get(id);

  if (store) {
    const long = { at: 0, proven: true, told: true, own: true };
    const proofs = person.provenIdentities.map(key => [key, long]);
    await store.run('UPDATE people SET identity_proofs = ? WHERE id = ?', [
      JSON.stringify(Object.fromEntries(proofs)),
      id,
    ]);
  }

  return person;
};

/**
 * Adds a person whose chat accounts are proven.
 *
 * @param {Services} services - The people service
 * @param {any} input - As `people.create` takes it
 * @param {Store} [store] - To make the accounts of long standing
 * @returns {Promise<any>} The person
 */
export const createProven = async (services, input, store) => {
  const { id } = await services.people.create(input);
  const person = await proveAccounts(services, id, store);

  return person;
};
