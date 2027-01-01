import { isGranted } from '#access/groups.mjs';
import { can } from '#access/index.mjs';
import { ROUTE_TAGS } from '#access/route-tags.mjs';
import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { OPERATORS } from '#git/queue/constants.mjs';
import { snapshot } from '#git/queue/removal.mjs';

import { personPrincipal, tokenPrincipal } from './audit.mjs';
import { personById } from './people-read.mjs';
import { actingAs, holderOf } from './person-tokens.mjs';
import { grants } from './token-askers.mjs';
import { lookup } from './tokens.mjs';

/** @import { Approval, Person, ServiceDeps, Services } from './types.d.ts' */
/** @typedef {{ tokenId?: string, personId?: string, person?: Person }} Asker */

/** A narrowed token asks for a removal as one commanding the merge queue. */
const COMMANDS = (() => {
  const tag = ROUTE_TAGS.get('POST /api/v1/merge-queue');

  return [...(tag?.any ?? []), ...(tag?.with ?? [])];
})();

// Whoever asked for a removal may have lost their access by the time a person
// agrees to it.

/**
 * The sign-ins of an MCP client. Each outlives the tokens it gets every hour.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} scope - The client, as the scope of its tokens
 * @returns {Promise<Asker[]>} Those that still stand
 */
const signIns = async (deps, scope) => {
  const held = await grants(deps);
  /** @type {Asker[]} */
  const found = [];

  for (const { clientId, accessTokenId, approvedById } of held) {
    if (`${OAUTH_SCOPE_PREFIX}${clientId}` !== scope) {
      continue;
    }
    const row = await deps.store.get(
      'SELECT * FROM api_tokens WHERE id = ? AND revoked = 0',
      [accessTokenId ?? null]
    );

    if (!row) {
      continue;
    }
    const holder = await holderOf(deps, row);

    if (holder) {
      const person = holder.person;
      found.push({
        tokenId: accessTokenId,
        personId: person?.id ?? approvedById ?? undefined,
        person: person && actingAs(person, holder, COMMANDS),
      });
    }
  }

  return found;
};

/**
 * Who asked, with the rights they have at this moment.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} asker - As `askerOf` told it
 * @param {number} askedAt - When it asked
 * @returns {Promise<Asker[]>} More than one only for a client that several
 * people signed in; none once their access ended, or for a token that was
 * converted since: what it asked before is nobody's
 */
const askersOf = async (deps, asker, askedAt) => {
  if (asker.startsWith(OAUTH_SCOPE_PREFIX)) {
    return signIns(deps, asker);
  }
  const personId = personPrincipal(asker);

  if (personId) {
    const person = await personById(deps, personId);
    return person ? [{ personId, person }] : [];
  }
  const tokenId = tokenPrincipal(asker);

  if (!tokenId) {
    return [{}];
  }
  const token = await lookup(deps, tokenId);

  if (!token || askedAt <= (token.convertedAt ?? -Infinity)) {
    return [];
  }
  const { person, ownerId } = token;

  return [
    {
      tokenId,
      personId: person?.id ?? ownerId,
      person: person && actingAs(person, token, COMMANDS),
    },
  ];
};

/**
 * Refuses a confirmed removal once whoever asked for it could not ask any more.
 *
 * @param {ServiceDeps} deps - The store, inside the deciding transaction
 * @param {Pick<Services, 'jobs' | 'projects'>} services - Where the entry is
 * @param {Pick<Approval, 'id' | 'detail'>} approval - The confirmed removal
 * @returns {Promise<{ actorPersonId?: string, tokenId?: string }>} The person
 * and token that asked, for the audit log, where they are known
 */
export const assertMayStillRemove = async (deps, services, approval) => {
  const row = await deps.store.get(
    'SELECT requester_id, created_at FROM approvals WHERE id = ?',
    [approval.id]
  );
  const askers = await askersOf(
    deps,
    row?.requester_id ?? '',
    Number(row?.created_at)
  );
  const { id } = snapshot.parse(approval.detail.removal);
  const job = await services.jobs.get(id);
  const project = await services.projects.get(job.projectId);
  const allowed = askers.every(
    ({ person }) =>
      !person ||
      can(person, 'instance.owner') ||
      OPERATORS.some(action => isGranted(person, action, project))
  );

  if (!askers.length || !allowed) {
    throw conflict(
      'Whoever asked for this may no longer change the merge queue. Deny it, and remove the entry yourself if it should go.'
    );
  }
  const [only, ...others] = askers;

  return others.length
    ? {}
    : { actorPersonId: only.personId, tokenId: only.tokenId };
};
