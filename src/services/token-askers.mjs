import {
  KV as OAUTH_KV,
  OAUTH_SCOPE_PREFIX,
  TWIN_PREFIX,
} from '#api/auth/oauth/constants.mjs';
import { fromJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { personPrincipal, tokenPrincipal } from './audit.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

/**
 * What MCP clients hold after somebody signed them in.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @returns {Promise<{ accessTokenId?: string, clientId?: string, approvedById?: string | null }[]>}
 * The grants
 */
export const grants = async ({ store }) => {
  const rows = await store.all(
    'SELECT namespace, key, value FROM kv WHERE namespace IN (?, ?)',
    [OAUTH_KV.refresh, OAUTH_KV.narrowedRefresh]
  );
  // One with switches counts only with its mark (`TWIN_PREFIX`).
  const marked = new Set(
    rows.flatMap(({ namespace, key }) =>
      namespace === OAUTH_KV.refresh && key.startsWith(TWIN_PREFIX)
        ? [key.slice(TWIN_PREFIX.length)]
        : []
    )
  );

  return rows
    .filter(({ namespace, key }) =>
      namespace === OAUTH_KV.refresh
        ? !key.startsWith(TWIN_PREFIX)
        : marked.has(key)
    )
    .map(row => fromJson(row.value, {}));
};

/**
 * Whose programs asked for some things. The tokens Vespiary gives its agents and
 * machines are nobody's.
 *
 * @param {Pick<ServiceDeps, 'store'>} deps - The store
 * @param {readonly (string | null)[]} askers - Who asked, as `askerOf` tells it
 * @returns {Promise<Map<string | null, (string | null)[] | null>>} The people
 * by who asked, null among them for nobody; null when the token or client that
 * asked is gone
 */
export const peopleBehindEach = async (deps, askers) => {
  const clients = askers.filter(asker => asker?.startsWith(OAUTH_SCOPE_PREFIX));
  const ids = [
    ...new Set(askers.flatMap(asker => tokenPrincipal(asker) ?? [])),
  ];
  /** @type {Awaited<ReturnType<typeof grants>>} */
  let held = [];
  /** @type {Row[]} */
  let rows = [];

  if (clients.length) {
    held = await grants(deps);
  }

  if (ids.length) {
    rows = await deps.store.all(
      `SELECT id, person_id, owner_id FROM api_tokens WHERE id IN ${sqlList(ids)}`,
      ids
    );
  }

  /** @type {Map<string | null, (string | null)[] | null>} */
  const people = new Map(
    askers.map(asker => [asker, [personPrincipal(asker)]])
  );

  for (const client of clients) {
    const own = held.filter(
      ({ clientId }) => `${OAUTH_SCOPE_PREFIX}${clientId}` === client
    );
    people.set(
      client,
      own.length > 0
        ? own.map(({ approvedById }) => approvedById ?? null)
        : null
    );
  }

  for (const id of ids) {
    const row = rows.find(token => token.id === id);
    people.set(id, row ? [row.person_id ?? row.owner_id] : null);
  }

  return people;
};

/**
 * Whose program asked for something (`peopleBehindEach`).
 *
 * @param {ServiceDeps} deps - The store
 * @param {string | null} asker - Who asked, as `askerOf` tells it
 * @returns {Promise<(string | null)[] | null>} The people, null in it for
 * nobody; null when the token or client that asked is gone
 */
export const peopleBehind = async (deps, asker) => {
  const people = await peopleBehindEach(deps, [asker]);

  return people.get(asker) ?? null;
};
