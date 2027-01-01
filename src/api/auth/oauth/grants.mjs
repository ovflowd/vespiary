import { hash } from 'node:crypto';

import { hasErrorCode } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { effectivePermissions } from '#services/permissions.mjs';

import {
  ACCESS_TTL_MS,
  CODE_VERIFIER,
  OAUTH_SCOPE_PREFIX,
  REFRESH_TTL_MS,
} from './constants.mjs';
import { OAuthError } from './errors.mjs';
import { required } from './forms.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { RevokeForm, TokenForm } from './forms.mjs' */
/** @import { OAuthStore } from './store.mjs' */
/** @import { Grant, OAuthClient, SignIn, TokenResponse } from './types.d.ts' */

/** @typedef {{ services: Services, store: OAuthStore, clock: Clock }} GrantDeps */

/**
 * The PKCE S256 challenge of a verifier (RFC 7636 §4.2).
 *
 * @param {string} verifier - The code verifier
 * @returns {string} Its challenge
 */
export const challengeOf = verifier => hash('sha256', verifier, 'base64url');

/**
 * The scope an access token carries: the client it was issued to.
 *
 * @param {string} clientId - The client
 * @returns {string} The token scope
 */
export const tokenScope = clientId => `${OAUTH_SCOPE_PREFIX}${clientId}`;

/**
 * The label of a client's access tokens, which is also the actor its calls
 * are audited and approvals are bound under (`token:<label>`). The name is
 * the client's own word, so the id keeps two clients of one name apart.
 *
 * @param {OAuthClient} client - The client
 * @returns {string} The label
 */
const accessLabel = client => `oauth:${client.name} (${client.id})`;

/** What a token request for a client removed meanwhile is told. */
const REMOVED = 'the client was removed: register again';

/**
 * What a token request is told once the person who approved it is gone, or
 * limited to some projects.
 */
const APPROVER_GONE =
  'the person who authorized this client was removed or limited to some projects: sign in again';

/** What a token request is told when a replay revoked its grant meanwhile. */
const REVOKED = 'the sign-in was revoked: sign in again';

/**
 * Personal grants use the person's current permissions on every call.
 * Owner grants end on loss of ownership. Older grants keep the original
 * role rules, including revocation when limited to some projects.
 *
 * @param {Services} services - The people service
 * @param {Grant} grant - The grant
 * @returns {Promise<Grant['role'] | null>} The role, or null when it ends
 */
const roleNow = async (services, grant) => {
  if (!grant.approvedById) {
    return grant.permissions ? null : grant.role;
  }

  let person;

  try {
    person = await services.people.get(grant.approvedById, { idOnly: true });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }

  if (grant.permissions) {
    return grant.permissions.includes('owner') &&
      !person.roles.includes('owner')
      ? null
      : 'observer';
  }
  if (person.roles.includes('owner')) {
    return grant.role;
  }

  return effectivePermissions(person).projects === null ? 'observer' : null;
};

/**
 * Creates a grant's access token, noted as part of its sign-in.
 *
 * @param {Services} services - The tokens service
 * @param {OAuthClient} client - The client
 * @param {Grant & { grantId: string }} grant - The grant
 * @param {Grant['role']} role - The role it still carries
 * @returns {ReturnType<Services['tokens']['create']> | ReturnType<Services['tokens']['createOAuth']>}
 * The access token
 */
const createAccess = (services, client, grant, role) => {
  const signIn = {
    grantId: grant.grantId,
    clientId: client.id,
    approvedById: grant.approvedById ?? null,
  };

  return grant.permissions && grant.approvedById
    ? services.tokens.createOAuth({
        clientId: client.id,
        personId: grant.approvedById,
        permissions: grant.permissions,
        access: grant.access,
        label: accessLabel(client),
        ttl: ACCESS_TTL_MS,
        signIn,
      })
    : services.tokens.create({
        ownerId: grant.approvedById ?? undefined,
        label: accessLabel(client),
        role,
        ttl: ACCESS_TTL_MS,
        scope: tokenScope(client.id),
        signIn,
      });
};

/**
 * Issues an access token, an API token with the role the grant still
 * carries (`roleNow`) that works on `/mcp` only, and a refresh token that
 * replaces itself on every use. A grant whose person was removed ends. The
 * client and the person are checked before, and again once both tokens are
 * stored: a removal or a change of access in between may have come too early
 * to find them. Then both are taken back and issuing starts over, so the
 * client is refused or gets tokens in its new role, not one that is already
 * revoked. A grant that ended in between is not started over.
 *
 * @param {GrantDeps} deps - The services, store and clock
 * @param {OAuthClient} client - The client
 * @param {Grant & { grantId: string }} grant - What was granted, by whom,
 * and the grant it belongs to
 * @returns {Promise<TokenResponse>} The token response
 */
const issue = async ({ services, store, clock }, client, grant) => {
  const registered = await store.touchClient(client);

  if (!registered) {
    throw new OAuthError('invalid_client', REMOVED, 401);
  }

  const role = await roleNow(services, grant);

  if (!role) {
    await revokeGrant({ services, store, clock }, grant.grantId);

    throw new OAuthError('invalid_grant', APPROVER_GONE);
  }

  const access = await createAccess(services, client, grant, role);
  const refresh = randomToken(32);
  const now = clock.now();

  await store.putRefresh(refresh, {
    grantId: grant.grantId,
    clientId: client.id,
    role,
    permissions: grant.permissions,
    access: grant.access,
    resource: grant.resource,
    approvedBy: grant.approvedBy,
    approvedById: grant.approvedById ?? null,
    createdAt: now,
    expiresAt: now + REFRESH_TTL_MS,
    accessTokenId: access.id,
  });

  const still = await store.getClient(client.id);
  const roleAfter = await roleNow(services, grant);
  // Read after the refresh token is stored: see `dropGrant`.
  const ended = await store.grantEnded(grant.grantId);

  if (ended || !still || roleAfter !== role) {
    await store.deleteRefresh(refresh);
    await revokeQuietly(services, access.id);

    // The client and the person may still have tokens, so a replay or the
    // client revoked the grant: starting over would bring it back.
    if (ended && still && roleAfter) {
      throw new OAuthError('invalid_grant', REVOKED);
    }

    return issue({ services, store, clock }, client, grant);
  }

  await store.prune();

  return {
    access_token: access.token,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refresh,
    scope: [role, ...(grant.permissions ?? []), ...(grant.access ?? [])].join(
      ' '
    ),
  };
};

/**
 * Ends a grant and revokes every token of it: its refresh tokens and the
 * access tokens issued with them.
 *
 * @param {GrantDeps} deps - The services and store
 * @param {string} grantId - The grant
 * @returns {Promise<void>}
 */
const revokeGrant = async ({ services, store }, grantId) => {
  const dropped = await store.dropGrant(grantId);

  for (const record of dropped) {
    await revokeQuietly(services, record.accessTokenId);
    await services.tokenGuard.signedOut(
      tokenScope(record.clientId),
      record.approvedById
    );
  }
};

/**
 * Ends the sign-in of an access token a person revokes: otherwise its client
 * refreshes into a new one. Codes the same person approved for that client and
 * it has not redeemed end too. Vespiary's own revoking, to replace a token or
 * narrow it, leaves the sign-in, and so does a client that revokes its access
 * token.
 *
 * @param {GrantDeps} deps - The services and store
 * @param {string} tokenId - The token being revoked
 * @returns {Promise<SignIn | null>} The sign-in ended, or null for a token of
 * none
 */
export const endSignIn = async (deps, tokenId) => {
  const signIn = await deps.store.signInOf(tokenId);

  if (signIn) {
    const pending = await deps.store.dropCodes(signIn);

    for (const grantId of new Set([signIn.grantId, ...pending])) {
      await revokeGrant(deps, grantId);
    }
  }

  return signIn;
};

/**
 * Makes the grants a person approved follow them at once, not at their
 * client's next refresh: a grant ends once they are removed from People or
 * limited to some projects, and one that carries more than they may give
 * now loses its access token, so the client refreshes into the role
 * `roleNow` leaves it. The people service calls this after every change of
 * a person's roles or permissions, wherever it was made.
 *
 * @param {GrantDeps} deps - The services and store
 * @param {string} personId - The person whose access changed
 * @returns {Promise<void>}
 */
export const followApprover = async (deps, personId) => {
  const records = await deps.store.grantsApprovedBy(personId);
  /** @type {Set<string>} */
  const ended = new Set();

  for (const record of records) {
    if (ended.has(record.grantId)) {
      continue;
    }

    const role = await roleNow(deps.services, record);

    if (!role) {
      ended.add(record.grantId);
      await revokeGrant(deps, record.grantId);
    } else if (role !== record.role) {
      await revokeQuietly(deps.services, record.accessTokenId);
    }
  }
};

/**
 * Answers a code or refresh token that cannot be used. One that was used
 * before means someone else holds a copy, so the grant it belongs to is
 * revoked, for the client and the thief alike; the client signs in again.
 *
 * @param {GrantDeps} deps - The services and store
 * @param {'code' | 'refresh'} kind - What was presented
 * @param {string} value - The code or refresh token
 * @returns {Promise<never>} Always throws `invalid_grant`
 */
const refuseReplay = async (deps, kind, value) => {
  const used = await deps.store.findUsed(kind, value);

  if (used) {
    await revokeGrant(deps, used.grantId);
    await deps.services.audit.record({
      actor: `oauth:${used.clientId}`,
      via: 'oauth',
      action: 'oauth.replay',
      target: used.clientId,
      data: { kind, grant: used.grantId },
    });
  }

  throw new OAuthError(
    'invalid_grant',
    kind === 'code'
      ? 'the code is unknown, used or expired'
      : 'the refresh token is unknown, used or expired'
  );
};

/**
 * Redeems an authorization code (RFC 6749 §4.1.3) with its PKCE verifier.
 * A code presented again revokes the tokens it gave (§4.1.2). Like a refresh
 * token, it is marked used before it is taken.
 *
 * @param {GrantDeps} deps - The services, store and clock
 * @param {OAuthClient} client - The authenticated client
 * @param {TokenForm} form - The token request
 * @returns {Promise<TokenResponse>} The tokens
 */
export const exchangeCode = async (deps, client, form) => {
  const code = required(form.code, 'code');
  const verifier = required(form.code_verifier, 'code_verifier');
  const found = await deps.store.findCode(code);

  // Not for another client's try: that would log a code used once as replayed.
  const own = found?.clientId === client.id;
  if (own && found?.grantId && found.expiresAt > deps.clock.now()) {
    await deps.store.putUsed('code', code, {
      grantId: found.grantId,
      clientId: found.clientId,
    });
  }

  // Taken once, by the delete: whoever loses finds the used record above.
  const record = await deps.store.takeCode(code);

  if (!record?.grantId || record.clientId !== client.id) {
    return refuseReplay(deps, 'code', code);
  }

  const redirectUri = form.redirect_uri;

  if (redirectUri !== undefined && redirectUri !== record.redirectUri) {
    throw new OAuthError(
      'invalid_grant',
      'redirect_uri differs from the authorization request'
    );
  }

  if (
    !CODE_VERIFIER.test(verifier) ||
    challengeOf(verifier) !== record.codeChallenge
  ) {
    throw new OAuthError('invalid_grant', 'the code verifier does not match');
  }

  const resource = form.resource;

  if (resource !== undefined && resource !== record.resource) {
    throw new OAuthError(
      'invalid_target',
      `tokens are issued for ${record.resource} only`
    );
  }

  await deps.services.tokenGuard.signedIn(
    tokenScope(client.id),
    record.approvedById
  );
  const tokens = await issue(deps, client, {
    ...record,
    grantId: record.grantId,
  });
  await deps.store.codeIssued(record.grantId);

  return tokens;
};

/**
 * Replaces a refresh token and its access token with new ones (RFC 6749 §6).
 * The old access token is revoked at once. A refresh token presented again
 * after it was replaced, or by another client, revokes the whole grant
 * (RFC 9700 §4.14.2). The token is marked used before it is taken, so a copy
 * presented while the first use is still under way gives the thief away too.
 *
 * @param {GrantDeps} deps - The services, store and clock
 * @param {OAuthClient} client - The authenticated client
 * @param {TokenForm} form - The token request
 * @returns {Promise<TokenResponse>} The tokens
 */
export const refreshGrant = async (deps, client, form) => {
  const token = required(form.refresh_token, 'refresh_token');
  const found = await deps.store.findRefresh(token);

  if (found && found.expiresAt > deps.clock.now()) {
    await deps.store.putUsed('refresh', token, {
      grantId: found.grantId,
      clientId: found.clientId,
    });
    await deps.store.noteSignIn(found);
  }

  const record = await deps.store.takeRefresh(token);

  if (!record) {
    return refuseReplay(deps, 'refresh', token);
  }

  if (record.clientId !== client.id) {
    await revokeQuietly(deps.services, record.accessTokenId);
    await revokeGrant(deps, record.grantId);

    throw new OAuthError(
      'invalid_grant',
      'the refresh token is unknown, used or expired'
    );
  }

  await revokeQuietly(deps.services, record.accessTokenId);

  return issue(deps, client, record);
};

/**
 * Revokes an API token, ignoring one already gone.
 *
 * @param {Services} services - The tokens service
 * @param {string} id - The token id
 * @returns {Promise<void>}
 */
export const revokeQuietly = async (services, id) => {
  try {
    await services.tokens.revoke(id);
  } catch {
    // Pruned or revoked already: nothing left to stop.
  }
};

/**
 * Revokes a refresh or access token the client holds (RFC 7009). A refresh
 * token ends its grant, also one already replaced: a refresh may be under way
 * with it. Unknown tokens and tokens of other clients are left alone, and the
 * answer is the same, so the endpoint tells nobody which tokens exist.
 *
 * @param {GrantDeps} deps - The services, store and clock
 * @param {OAuthClient} client - The authenticated client
 * @param {RevokeForm} form - The revocation request
 * @returns {Promise<void>}
 */
export const revokeToken = async (deps, client, form) => {
  const token = required(form.token, 'token');
  const held = await deps.store.findRefresh(token);
  // A token is marked used before it is taken, so one of the two finds it.
  const used = await deps.store.findUsed('refresh', token);
  const refresh = held ?? used;

  if (refresh) {
    if (refresh.clientId === client.id) {
      await revokeGrant(deps, refresh.grantId);
    }

    return;
  }

  const access = await deps.services.tokens.verify(token);

  if (access?.scope === tokenScope(client.id)) {
    await revokeQuietly(deps.services, access.id);
  }
};
