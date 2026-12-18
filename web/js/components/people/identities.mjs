/**
 * Every chat identity of a person, as `[platform, id]` pairs.
 *
 * @param {any} person - A person from GET /people
 * @returns {[string, string][]} Platform and user id of each identity
 */
export const identitiesOf = person =>
  Object.entries(
    /** @type {Record<string, string[]>} */ (person.identities)
  ).flatMap(([platform, ids]) =>
    ids.map(id => /** @type {[string, string]} */ ([platform, id]))
  );
