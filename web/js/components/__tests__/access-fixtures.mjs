import { defaultBoxes, heldBoxes, ROWS } from '#access/catalogue.mjs';
import { GROUPS } from '#access/groups.mjs';

/**
 * What `GET /tokens/access` answers somebody, from the server's own catalogue.
 *
 * @param {string} role - A built-in role, whose permissions they hold
 * everywhere
 * @returns {{ rows: typeof ROWS, defaults: string[], held: string[], owner: boolean }}
 * The answer
 */
export const switchesFor = role => {
  const permissions = [...(GROUPS[role]?.permissions ?? [])];
  const owner = role === 'owner';

  return {
    rows: ROWS,
    defaults: defaultBoxes(),
    held: heldBoxes({
      roles: owner ? ['owner'] : [],
      permissions: null,
      groups: [{ group: role, name: role, permissions, projects: null }],
    }),
    owner,
  };
};
